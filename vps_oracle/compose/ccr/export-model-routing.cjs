"use strict";
// Exports a *safe* projection of ccr's claude-code profiles (just the model
// routing strings: model/fableModel/opusModel/sonnetModel/haikuModel) to a plain JSON
// file outside the sensitive ccr-data volume, so other containers (switchboard)
// can read per-group model-tier config without ever touching config.sqlite —
// that file also holds every provider's raw API key and the admin panel
// token, and its directory is 700 root:root by design. Nothing containing a
// key ever leaves this process.
//
// Why this exists: Claude Code's fable/opus/sonnet/haiku tier switching only
// works if ANTHROPIC_DEFAULT_{FABLE,OPUS,SONNET,HAIKU}_MODEL are present in
// the CLI's own environment *before* it starts — ccr's gateway does not infer
// tier from the literal "model" string in an incoming request. See
// docs/misc/2026-08-20-ccr-third-party-model-compat-lessons.md.
//
// Regenerates on every config.sqlite change (fs.watch, debounced) plus a 30s
// safety-net poll in case an inotify event is ever missed. Runs in every
// node process ccr starts (loaded via NODE_OPTIONS --require, same mechanism
// as sse-coalesce.cjs), so it's idempotent and process-local.
//
// After a successful write, best-effort-notifies switchboard (same "proxy"
// docker network, reachable by container name) so it re-syncs each group's
// .env tier vars immediately instead of waiting for someone to load its page
// or for its own poll — push, not poll, on both hops. A failed/timed-out
// notify is not an error: switchboard's own page-load self-heal is still the
// backstop, so a save while switchboard is briefly unreachable just means
// that one save waits for the backstop instead of applying instantly.
//
// Write + notify happen only when the exported content actually changed. An
// earlier version rewrote and notified unconditionally on every poll, and with
// one poller per node process (plus fs.watch echoes) that hit switchboard's
// /refresh ~6 times every 30s — each one spawning a status.sh per switch —
// for a file whose content never changed.
//
// A ccr config save restarts the gateway ~500ms later, which is exactly when
// the debounced watcher in the outgoing process writes routing.json and fires
// its fire-and-forget notify — the process is often killed before that POST
// lands, and the replacement process used to see identical content and stay
// silent, so the change never reached the groups' .env files. To close that
// race without notifying on every process start (the container healthcheck is
// a short-lived `node -e` that loads these hooks every 30s), successful
// notifications are recorded in a `.notified-hash` sidecar next to
// routing.json. Every write, process startup and 30s poll compares
// routing.json's sha256 against that sidecar and notifies whenever they
// differ, so a lost notify is retried by the next process/poll and normal
// runs stay silent.

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const CONFIG_DB = "/data/.claude-code-router/config.sqlite";
const OUT_DIR = "/model-routing";
const OUT_FILE = path.join(OUT_DIR, "routing.json");
const NOTIFIED_HASH_FILE = path.join(OUT_DIR, ".notified-hash");
const DEBOUNCE_MS = 500;
const SAFETY_POLL_MS = 30000;
const SWITCHBOARD_REFRESH_URL = "http://switchboard:8091/refresh";
const NOTIFY_TIMEOUT_MS = 2000;

function readClaudeCodeProfiles() {
  const Database = require("/app/node_modules/better-sqlite3");
  const db = new Database(CONFIG_DB, { readonly: true, fileMustExist: true });
  try {
    const row = db
      .prepare("SELECT value_json FROM app_config WHERE key = 'default'")
      .get();
    if (!row) return {};
    const cfg = JSON.parse(row.value_json);
    const profiles = cfg?.profile?.profiles ?? [];
    const out = {};
    for (const p of profiles) {
      if (p.agent !== "claude-code" || !p.id) continue;
      out[p.id] = {
        model: p.model || "",
        fableModel: p.fableModel || "",
        opusModel: p.opusModel || "",
        sonnetModel: p.sonnetModel || "",
        haikuModel: p.haikuModel || "",
      };
    }
    return out;
  } finally {
    db.close();
  }
}

function writeRoutingFile() {
  let data;
  try {
    data = readClaudeCodeProfiles();
  } catch (err) {
    console.error(
      "[export-model-routing] failed to read config.sqlite:",
      err.message,
    );
    return false;
  }
  const body = `${JSON.stringify(data, null, 2)}\n`;
  let current = null;
  try {
    current = fs.readFileSync(OUT_FILE, "utf8");
  } catch {
    // missing/unreadable: fall through and (re)write it
  }
  if (current === body) return false;
  try {
    fs.mkdirSync(OUT_DIR, { recursive: true, mode: 0o755 });
    // Every node process ccr starts runs this same script (loaded via
    // NODE_OPTIONS), so writes race across processes; a per-PID tmp name
    // keeps each writer's rename() atomic and independent instead of
    // occasionally renaming a sibling process's half-written tmp file out
    // from under it.
    const tmp = `${OUT_FILE}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, body, {
      mode: 0o644,
    });
    fs.renameSync(tmp, OUT_FILE);
    fs.chmodSync(OUT_FILE, 0o644);
    fs.chmodSync(OUT_DIR, 0o755);
    // stderr only, never stdout: ccr's own entrypoint captures a node
    // subprocess's stdout verbatim to embed the admin-panel token into its
    // generated nginx config — any stdout noise from a --require'd script
    // (including this one) lands inline in that config and breaks nginx.
    // Verified by reproducing the exact corruption with console.log here;
    // sse-coalesce.cjs already gets this right (console.error throughout).
    console.error(
      `[export-model-routing] wrote ${OUT_FILE} (${Object.keys(data).length} profiles)`,
    );
    notifyIfUnnotified();
    return true;
  } catch (err) {
    console.error(
      "[export-model-routing] failed to write routing.json:",
      err.message,
    );
    return false;
  }
}

function hashRoutingFile() {
  try {
    return crypto.createHash("sha256").update(fs.readFileSync(OUT_FILE)).digest("hex");
  } catch {
    return null;
  }
}

async function notifyIfUnnotified() {
  const hash = hashRoutingFile();
  if (!hash) return;
  let notified = null;
  try {
    notified = fs.readFileSync(NOTIFIED_HASH_FILE, "utf8").trim();
  } catch {
    // never notified successfully: fall through and notify
  }
  if (notified === hash) return;
  try {
    const response = await fetch(SWITCHBOARD_REFRESH_URL, {
      method: "POST",
      signal: AbortSignal.timeout(NOTIFY_TIMEOUT_MS),
    });
    if (!response.ok) {
      console.error(
        `[export-model-routing] switchboard notify returned HTTP ${response.status} (non-fatal)`,
      );
      return;
    }
    const tmp = `${NOTIFIED_HASH_FILE}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${hash}\n`, { mode: 0o644 });
    fs.renameSync(tmp, NOTIFIED_HASH_FILE);
    fs.chmodSync(NOTIFIED_HASH_FILE, 0o644);
  } catch (err) {
    // Best-effort only — see the header comment for why this is fine to
    // ignore (switchboard's own page-load self-heal is the backstop, and the
    // next write/startup/poll retries while the hash still differs).
    console.error(
      "[export-model-routing] switchboard notify failed (non-fatal):",
      err.message,
    );
  }
}

let pendingWrite = null;
function scheduleWrite() {
  if (pendingWrite) clearTimeout(pendingWrite);
  pendingWrite = setTimeout(() => {
    pendingWrite = null;
    writeRoutingFile();
  }, DEBOUNCE_MS);
  pendingWrite.unref();
}

function ensureOutDirWritableByServiceUser() {
  // Since ccr v3.1.5 the container runs as uid 10001 (ccr) after the entrypoint
  // chowns /data; this bind mount is outside /data, so on a fresh checkout the
  // host directory is still ubuntu:ubuntu 755 and the service user cannot write
  // routing.json. The entrypoint's bootstrap `node -e` commands run as root
  // before dropping privileges and load this file via NODE_OPTIONS, so adjust
  // the directory mode here once per container start.
  if (typeof process.getuid !== "function" || process.getuid() !== 0) return;
  try {
    fs.chmodSync(OUT_DIR, 0o777);
  } catch (err) {
    console.error(
      "[export-model-routing] could not chmod " + OUT_DIR + ":",
      err.message,
    );
  }
}

function install() {
  if (globalThis.__ccrModelRoutingExportInstalled) return;
  globalThis.__ccrModelRoutingExportInstalled = true;

  ensureOutDirWritableByServiceUser();
  // If this process rewrote the file it already called notifyIfUnnotified();
  // otherwise check here so a change whose predecessor was killed mid-notify
  // (see the header comment) still propagates. No-op when the hash sidecar
  // matches, so short-lived `node -e` processes stay quiet.
  if (!writeRoutingFile()) notifyIfUnnotified();

  const dir = path.dirname(CONFIG_DB);
  const base = path.basename(CONFIG_DB);
  try {
    // Watch only the exact main db filename, NOT "-wal"/"-shm": config.sqlite
    // runs in WAL mode, and merely *opening a readonly connection* creates
    // (or touches) config.sqlite-wal/-shm on disk with no real config change
    // — watching those too made every export read its own side effect as a
    // fresh "config changed" event, an infinite self-triggering loop (this
    // was verified against a snapshot of the volume before landing this
    // fix). A real save, by contrast, does update the main file's mtime
    // (checkpointed on connection close), so this alone still catches every
    // actual change; the 30s safety poll below covers anything unusual
    // (e.g. an app write pattern that defers checkpointing).
    const watcher = fs.watch(dir, { persistent: false }, (_event, filename) => {
      if (filename === base) scheduleWrite();
    });
    watcher.unref?.();
  } catch (err) {
    console.error("[export-model-routing] fs.watch unavailable:", err.message);
  }
  setInterval(() => {
    if (!writeRoutingFile()) notifyIfUnnotified();
  }, SAFETY_POLL_MS).unref();

  console.error(
    `[export-model-routing] watching ${dir} for ${base} changes (+${SAFETY_POLL_MS / 1000}s safety poll)`,
  );
}

install();

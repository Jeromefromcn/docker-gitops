"use strict";
// Outgoing tool-schema sanitiser for the ccr gateway.
//
// DeepSeek's request validator rejects JSON-Schema `pattern` values that use
// the `\0` escape, and it rejects them by refusing the whole request:
//
//   400 Invalid schema for function 'Artifact': {"type":"string",
//   "minLength":1,"maxLength":1024,"pattern":"^[^\\0]*$"} is not valid
//   under any of the schemas listed in the 'anyOf' keyword
//
// `\0` is a perfectly legal regex escape for NUL, but their validator will
// not take it — while `\u0000`, which means exactly the same thing, it will.
// Claude Code's `Artifact` tool ships that pattern on `file_paths.items` in
// its richer variant, and that variant is frozen into a session's prompt
// snapshot when the session is created. The result is a session that cannot
// talk to DeepSeek at all, while a freshly created one works: the old session
// keeps re-sending the old tool schema, the new one never had the field.
// See docs/incidents/2026-09-25-ccr-deepseek-artifact-schema-400.md.
//
// Where it hooks: the gateway does NOT send provider requests through
// globalThis.fetch — the only such call it makes is its own
// /__ccr/raw-trace-sync upload. Provider requests go out through undici's
// Dispatcher.dispatch(), with `opts.body` an AsyncGenerator of chunks. So
// dispatch is the primary hook; fetch is wrapped as defence in depth, the
// same shape sse-coalesce.cjs uses for the response side.
//
// What it will and will not touch. This middleware sits in front of *all*
// provider traffic, so it only ever rewrites `pattern` values that hang off a
// tool definition — `tools[].input_schema` (Anthropic shape) and
// `tools[].function.parameters` (OpenAI shape). A `\0` sitting in message
// text, a system prompt, or a tool description is left exactly as it is:
// rewriting those would silently alter conversation content. The body is
// buffered (bounded — see CCR_SCHEMA_SANITIZE_MAX_BYTES) so it can be parsed
// as a whole; it is re-serialised only when something actually changed.
//
// Any error, an unparseable body, an unknown chunk type, or a body over the
// cap all fall back to forwarding the original bytes untouched. The rewrite
// also drops `content-length` and `content-encoding` from the outgoing
// headers, since the body gets longer (3 -> 7 bytes per escaped `\0`) and any
// length the caller computed would be stale — the same reasoning
// sse-coalesce.cjs applies to the response side.
//
// Per-model request parameter filtering (CCR_PARAM_FILTERS):
//
// Some models reject a standard sampling parameter (for example an endpoint
// that refuses `temperature`, like Anthropic's reasoning models). There is no
// per-provider switch for that in CCR v3.1.x, so the same request hook also
// drops configured top-level fields from the upstream request body:
//
//   CCR_PARAM_FILTERS='{"*|subq-savant-1.4-free": ["temperature"]}'
//
// The JSON object maps `<host-glob>|<model-glob>` to the field names to
// delete. Matching happens on the final upstream request body: `model` is
// the provider model id after CCR's routing/translation, and the host comes
// from the undici dispatch origin (or the fetch URL). `*` wildcards are
// supported on both sides; host matching is case-insensitive, model matching
// is exact/case-sensitive. A rule only fires when both host and model match,
// so a model id shared by two providers can be scoped to one host. Fields
// are only removed from the top level of a JSON object body, and the bytes
// are re-serialised only when a field was actually removed.

// A pattern holding `\0` reaches us as wire JSON, where the backslash is
// itself escaped: the bytes on the wire are `\\0`.
const WIRE_MARKER = "\\\\0";
// Once parsed, the escape is a single backslash followed by "0". The
// negative lookahead leaves octal escapes such as `\012` alone.
const DECODED_ESCAPE = /\\0(?![0-9])/g;
const DECODED_REPLACEMENT = "\\u0000";

const BINARY_CONTENT_TYPE =
  /multipart\/|application\/octet-stream|image\/|audio\/|video\//i;

const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;

const schemaEnabled = process.env.CCR_SCHEMA_SANITIZE !== "0";
const debug = process.env.CCR_SCHEMA_SANITIZE_DEBUG === "1";
const paramDebug = process.env.CCR_PARAM_FILTER_DEBUG === "1";

// Core request fields that a typo in CCR_PARAM_FILTERS must never delete.
const PROTECTED_PARAMS = new Set([
  "model",
  "messages",
  "input",
  "system",
  "instructions",
  "tools",
  "tool_choice",
  "stream",
  "max_tokens",
  "max_output_tokens",
]);

function maxBytes() {
  const v = parseInt(process.env.CCR_SCHEMA_SANITIZE_MAX_BYTES, 10);
  return Number.isFinite(v) && v > 0 ? v : DEFAULT_MAX_BYTES;
}

let rewrites = 0;
let paramStrips = 0;

function note(msg) {
  console.error("[sanitize-tool-schema] " + msg);
}

// `*` is the only wildcard; everything else is matched literally (model ids
// contain dots, which must not become regex wildcards).
function globMatches(pattern, value, ignoreCase) {
  if (pattern === "*") return true;
  const escaped = pattern
    .replace(/[|\\{}()[\]^$+?.]/g, "\\$&")
    .replace(/\*/g, ".*");
  return new RegExp("^" + escaped + "$", ignoreCase ? "i" : "").test(value);
}

function parseParamFilterRules(raw) {
  if (typeof raw !== "string" || raw.trim() === "") return [];
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    note("ignoring CCR_PARAM_FILTERS (invalid JSON): " + ((e && e.message) || e));
    return [];
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    note("ignoring CCR_PARAM_FILTERS (expected a JSON object)");
    return [];
  }
  const rules = [];
  for (const [key, value] of Object.entries(parsed)) {
    const rawParams = Array.isArray(value) ? value : [value];
    const params = [];
    for (const rawParam of rawParams) {
      if (typeof rawParam !== "string" || rawParam.trim() === "") continue;
      const param = rawParam.trim();
      if (PROTECTED_PARAMS.has(param)) {
        note("ignoring protected parameter \"" + param + "\" in rule \"" + key + "\"");
        continue;
      }
      if (!params.includes(param)) params.push(param);
    }
    if (params.length === 0) {
      note("ignoring CCR_PARAM_FILTERS rule \"" + key + "\" (no usable parameters)");
      continue;
    }
    const sep = key.indexOf("|");
    const hostPattern = (sep >= 0 ? key.slice(0, sep) : "*").trim() || "*";
    const modelPattern = (sep >= 0 ? key.slice(sep + 1) : key).trim();
    if (!modelPattern) {
      note("ignoring CCR_PARAM_FILTERS rule \"" + key + "\" (empty model pattern)");
      continue;
    }
    rules.push({
      key,
      hostPattern: hostPattern.toLowerCase(),
      modelPattern,
      params,
    });
  }
  return rules;
}

function hostFromOrigin(value) {
  try {
    let raw = value;
    if (raw && typeof raw === "object") {
      raw = typeof raw.url === "string"
        ? raw.url
        : typeof raw.href === "string"
          ? raw.href
          : "";
    }
    if (typeof raw !== "string" || raw === "") return "";
    const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw)
      ? raw
      : "https://" + raw;
    return new URL(withScheme).hostname.toLowerCase();
  } catch {
    return "";
  }
}

function stripParamsForModel(doc, host, rules) {
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return 0;
  if (typeof doc.model !== "string" || doc.model === "") return 0;
  let changed = 0;
  for (const rule of rules || []) {
    if (!globMatches(rule.hostPattern, host || "", true)) continue;
    if (!globMatches(rule.modelPattern, doc.model, false)) continue;
    for (const param of rule.params) {
      if (!Object.prototype.hasOwnProperty.call(doc, param)) continue;
      delete doc[param];
      changed += 1;
    }
  }
  return changed;
}

const paramFilters = parseParamFilterRules(process.env.CCR_PARAM_FILTERS);

function hasConfiguredParam(text) {
  for (const rule of paramFilters) {
    for (const param of rule.params) {
      if (text.indexOf("\"" + param + "\"") !== -1) return true;
    }
  }
  return false;
}

// Rewrite every `pattern` inside a JSON Schema subtree, in place.
// Returns how many values changed.
function fixPatterns(node) {
  let changed = 0;
  const walk = (n) => {
    if (!n || typeof n !== "object") return;
    if (Array.isArray(n)) {
      for (const item of n) walk(item);
      return;
    }
    if (typeof n.pattern === "string" && n.pattern.indexOf("\\0") !== -1) {
      const fixed = n.pattern.replace(DECODED_ESCAPE, DECODED_REPLACEMENT);
      if (fixed !== n.pattern) {
        n.pattern = fixed;
        changed += 1;
      }
    }
    for (const key of Object.keys(n)) walk(n[key]);
  };
  walk(node);
  return changed;
}

// Rewrite a parsed request document: tool definitions only, nothing else.
function fixRequestDocument(doc) {
  if (!doc || typeof doc !== "object") return 0;
  const tools = Array.isArray(doc.tools) ? doc.tools : [];
  let changed = 0;
  for (const tool of tools) {
    if (!tool || typeof tool !== "object") continue;
    changed += fixPatterns(tool.input_schema); // Anthropic shape
    if (tool.function && typeof tool.function === "object") {
      changed += fixPatterns(tool.function.parameters); // OpenAI shape
    }
  }
  return changed;
}

// Returns the rewritten body text, or null when nothing needed changing.
// context.origin is the upstream URL/origin (used only for parameter rules).
function rewriteJsonText(text, context) {
  if (typeof text !== "string") return null;
  const schemaCandidate = schemaEnabled && text.indexOf(WIRE_MARKER) !== -1;
  const paramCandidate = paramFilters.length > 0 && hasConfiguredParam(text);
  if (!schemaCandidate && !paramCandidate) return null;
  let doc;
  try {
    doc = JSON.parse(text);
  } catch {
    return null; // not JSON, or not JSON we can round-trip: leave it alone
  }
  const fixedPatterns = schemaCandidate ? fixRequestDocument(doc) : 0;
  const host = hostFromOrigin(context && (context.origin || context.url));
  const strippedParams = paramCandidate ? stripParamsForModel(doc, host, paramFilters) : 0;
  if (fixedPatterns === 0 && strippedParams === 0) return null;
  if (fixedPatterns > 0) {
    rewrites += fixedPatterns;
    note("rewrote " + fixedPatterns + " pattern value(s) (total " + rewrites + ")");
  }
  if (strippedParams > 0) {
    paramStrips += strippedParams;
    note(
      "removed " + strippedParams + " parameter field(s) for model " + doc.model +
      " (host " + (host || "?") + ", total " + paramStrips + ")"
    );
  }
  return JSON.stringify(doc);
}

function toBuffer(chunk) {
  if (typeof chunk === "string") return Buffer.from(chunk, "utf8");
  if (chunk instanceof Uint8Array) return Buffer.from(chunk);
  return null;
}

// Buffered rewrite of an async-iterable body: collect, parse, fix, re-emit.
// Passes the body through chunk-by-chunk, untouched, as soon as anything
// unexpected turns up (unknown chunk type, or more than the size cap).
async function* rewriteStream(iterable, label, context) {
  const collected = [];
  let total = 0;
  let passthrough = false;

  for await (const chunk of iterable) {
    if (passthrough) {
      yield chunk;
      continue;
    }
    const buf = toBuffer(chunk);
    if (buf === null) {
      passthrough = true;
      note("unknown chunk type, forwarding body untouched (" + label + ")");
      for (const b of collected) yield b;
      collected.length = 0;
      yield chunk;
      continue;
    }
    collected.push(buf);
    total += buf.length;
    if (total > maxBytes()) {
      passthrough = true;
      note("body over " + maxBytes() + " bytes, forwarding untouched (" + label + ")");
      for (const b of collected) yield b;
      collected.length = 0;
    }
  }

  if (passthrough) return;

  const original = Buffer.concat(collected);
  const fixed = rewriteJsonText(original.toString("utf8"), context);
  if (debug || paramDebug) {
    note("stream done (" + label + "), " + original.length + " bytes, " +
      (fixed === null ? "unchanged" : "rewritten"));
  }
  yield fixed === null ? original : Buffer.from(fixed, "utf8");
}

function contentTypeOf(headers) {
  try {
    if (!headers) return "";
    if (typeof headers.get === "function") return String(headers.get("content-type") || "");
    if (Array.isArray(headers)) {
      for (let i = 0; i < headers.length; i += 2) {
        if (String(headers[i]).toLowerCase() === "content-type") return String(headers[i + 1] || "");
      }
      return "";
    }
    for (const k of Object.keys(headers)) {
      if (k.toLowerCase() === "content-type") return String(headers[k] || "");
    }
  } catch {
    /* treat as unknown */
  }
  return "";
}

function headerNames(headers) {
  try {
    if (!headers) return "";
    if (Array.isArray(headers)) {
      const out = [];
      for (let i = 0; i < headers.length; i += 2) out.push(String(headers[i]));
      return out.join(",");
    }
    if (typeof headers.forEach === "function") {
      const out = [];
      headers.forEach((_v, k) => out.push(String(k)));
      return out.join(",");
    }
    return Object.keys(headers).join(",");
  } catch {
    return "?";
  }
}

// The rewrite changes the body length, so any content-length the caller had
// computed is stale; content-encoding would be too, since the bytes changed.
function stripStaleHeaders(headers) {
  const drop = new Set(["content-length", "content-encoding"]);
  try {
    if (!headers) return headers;
    if (Array.isArray(headers)) {
      const kept = [];
      for (let i = 0; i < headers.length; i += 2) {
        if (drop.has(String(headers[i]).toLowerCase())) continue;
        kept.push(headers[i], headers[i + 1]);
      }
      return kept;
    }
    if (typeof headers.delete === "function") {
      for (const name of drop) headers.delete(name);
      return headers;
    }
    for (const k of Object.keys(headers)) {
      if (drop.has(k.toLowerCase())) delete headers[k];
    }
    return headers;
  } catch {
    return headers;
  }
}

// Rewrite a body of any shape we understand. Returns the replacement, or the
// original when nothing needed changing (callers compare by identity).
function rewriteBody(body, headers, label, context) {
  try {
    if (typeof body === "string") return rewriteJsonText(body, context) ?? body;
    if (body instanceof Uint8Array) {
      const fixed = rewriteJsonText(Buffer.from(body).toString("utf8"), context);
      return fixed === null ? body : Buffer.from(fixed, "utf8");
    }
    const iterable =
      body &&
      (typeof body[Symbol.asyncIterator] === "function" || typeof body[Symbol.iterator] === "function");
    if (iterable) {
      if (BINARY_CONTENT_TYPE.test(contentTypeOf(headers))) {
        if (debug || paramDebug) note("binary content-type, body left untouched (" + label + ")");
        return body;
      }
      return rewriteStream(body, label, context);
    }
    if (body !== undefined && body !== null && typeof body === "object" && debug) {
      note("body is a " + (body.constructor && body.constructor.name) + ", not inspected (" + label + ")");
    }
  } catch (e) {
    note("body rewrite failed, forwarding original: " + ((e && e.message) || e));
  }
  return body;
}

let installed = false;
function install() {
  if (installed) return { ok: true, already: true };
  installed = true;
  if (!schemaEnabled && paramFilters.length === 0) {
    note("disabled (CCR_SCHEMA_SANITIZE=0, no CCR_PARAM_FILTERS)");
    return { ok: true, disabled: true };
  }
  if (paramFilters.length > 0) {
    note("loaded " + paramFilters.length + " parameter filter rule(s)");
  }

  const wrapFetchFn = (label, fetchFn) => {
    const realFetch = fetchFn;
    return function (input, init) {
      if (init && init.body !== undefined) {
        try {
          const context = { origin: input };
          const body = rewriteBody(init.body, init.headers, label, context);
          if (body !== init.body) {
            init = Object.assign({}, init, { body, headers: stripStaleHeaders(init.headers) });
          }
        } catch {
          /* fall through with the original init */
        }
      }
      return realFetch(input, init);
    };
  };

  const wrapDispatch = (label, d) => {
    if (!d || typeof d.dispatch !== "function" || d.__schemaSanitize) return;
    const realDispatch = d.dispatch;
    d.dispatch = function (opts, handlers) {
      try {
        if (opts && opts.body !== undefined) {
          const context = { origin: opts.origin };
          const body = rewriteBody(opts.body, opts.headers, label, context);
          if (body !== opts.body) {
            const patched = Object.assign({}, opts);
            patched.body = body;
            patched.headers = stripStaleHeaders(opts.headers);
            if (debug || paramDebug) {
              note("dispatch body replaced (" + label + "); headers were [" + headerNames(opts.headers) + "]");
            }
            return realDispatch.call(this, patched, handlers);
          }
        }
      } catch (e) {
        note("dispatch rewrite failed, forwarding original: " + ((e && e.message) || e));
      }
      return realDispatch.call(this, opts, handlers);
    };
    try {
      d.__schemaSanitize = true;
    } catch {
      /* non-writable marker is fine */
    }
    note("patched dispatcher " + label);
  };

  const patchUndici = (label, undici) => {
    if (!undici || undici.__schemaSanitizePatched) return;
    try {
      undici.__schemaSanitizePatched = true;
    } catch {
      /* ignore */
    }
    try {
      if (typeof undici.fetch === "function") {
        undici.fetch = wrapFetchFn(label + ".fetch", undici.fetch);
      }
    } catch {
      /* frozen exports */
    }
    // Mirror sse-coalesce: cover dispatchers created after we load, not just
    // the one that happens to be current now.
    try {
      if (typeof undici.getGlobalDispatcher === "function") {
        const realGet = undici.getGlobalDispatcher;
        undici.getGlobalDispatcher = function () {
          const d = realGet.call(this);
          wrapDispatch(label + " global", d);
          return d;
        };
      }
    } catch {
      /* frozen exports */
    }
    try {
      if (typeof undici.setGlobalDispatcher === "function") {
        const realSet = undici.setGlobalDispatcher;
        undici.setGlobalDispatcher = function (d) {
          wrapDispatch(label + " set", d);
          return realSet.call(this, d);
        };
      }
    } catch {
      /* frozen exports */
    }
    try {
      wrapDispatch(label + " current", undici.getGlobalDispatcher());
    } catch {
      /* ignore */
    }
  };

  let patched = 0;
  try {
    const d = Object.getOwnPropertyDescriptor(globalThis, "fetch");
    if (d && (d.writable || d.set)) {
      globalThis.fetch = wrapFetchFn("globalThis.fetch", globalThis.fetch);
      patched += 1;
    }
  } catch (e) {
    note("global patch failed: " + ((e && e.message) || e));
  }

  const candidates = [
    process.env.CCR_UNDICI_MODULE,
    "/app/node_modules/@the-next-ai/ai-gateway/node_modules/undici",
    "/app/packages/core/node_modules/undici",
    "/app/node_modules/undici",
    "undici",
  ].filter(Boolean);
  for (const spec of candidates) {
    try {
      patchUndici("undici [" + spec + "]", require(spec));
    } catch {
      /* candidate not loadable; fine */
    }
  }
  return { ok: patched > 0, patched };
}

module.exports = {
  install,
  fixPatterns,
  fixRequestDocument,
  rewriteJsonText,
  rewriteBody,
  rewriteStream,
  stripStaleHeaders,
  parseParamFilterRules,
  stripParamsForModel,
  globMatches,
  hostFromOrigin,
};

// Auto-install on load: the module is mounted into every node process in the
// container via NODE_OPTIONS --require, which merely loads the file.
install();

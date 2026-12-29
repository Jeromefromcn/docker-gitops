# vps_oracle/host-native/claude-session-bridge

Host-native systemd user service for the [claude-session-bridge](https://github.com/Jeromefromcn/claude-session-bridge) daemon: keeps the official Claude Code VS Code extension as the desktop UI while a local daemon owns each session, so sessions survive VS Code / extension disconnects, and serves the bridge's minimal mobile web UI.

The **source code is not in this repo** — it is the upstream project checked out at `/home/ubuntu/jerome/claude-session-bridge`. This directory only owns the deployment: the systemd unit, the firewall/NPM wiring, and this documentation. Code updates are `git pull` in that checkout followed by a service restart.

## What is deployed

| Piece | Where it lives | Managed by |
|---|---|---|
| Daemon (Node 20 `/usr/bin/node`, `src/daemon/main.mjs`) | systemd user service `claude-session-bridge.service`, unit symlinked from [`systemd/claude-session-bridge.service`](systemd/claude-session-bridge.service) | this repo (`vps_oracle/host-native/claude-session-bridge/`), with linger enabled |
| State / socket / log | `/home/ubuntu/.local/state/claude-session-bridge/` (`daemon.sock`, `daemon.log`; rotated 5 MiB × 3 by the daemon itself) | runtime state, not in git |
| VS Code wrapper | `vps_oracle/dotfiles/vscode/machine-settings.json` → `claudeCode.claudeProcessWrapper: /home/ubuntu/jerome/claude-session-bridge/bin/csb-wrapper.sh`, and `claudeCode.environmentVariables` sets `CSB_DAEMON_AUTOSTART=0` | this repo (`vps_oracle/dotfiles/`) |
| Reverse proxy | NPM proxy host `csb.jerome.cloudns.asia` → `172.19.0.1:3888`, access list `self-only-and-auth` | NPM (created with `vps_oracle/compose/npm/add-proxy-host.sh`) |
| Firewall | `172.19.0.3/32 → tcp/3888` (NPM container → host gateway) in [`../host-firewall/host-firewall.sh`](../host-firewall/host-firewall.sh) | this repo (`vps_oracle/host-native/host-firewall/`) |
| Homepage card | `vps_oracle/compose/homepage/config/services.yaml` | this repo |

## Why the daemon binds 172.19.0.1 and needs a firewall rule

The bridge supports only `127.0.0.1` (loopback) or a specific bind address — there is no multi-address bind. To let the NPM **container** (on the docker `proxy` network, static IP `172.19.0.3`) reach it, the daemon binds the `proxy` network's own gateway address on the host, `172.19.0.1`, instead of `127.0.0.1`. It is deliberately not bound to `0.0.0.0` / the public interface.

A container-originated packet to `172.19.0.1:3888` is addressed to the host itself, so it traverses the host `INPUT` chain, which defaults to `REJECT` — hence the explicit `-s 172.19.0.3/32 --dport 3888` accept rule in `host-firewall.sh` (same shape as the removed cc-window rule and the NodePort-relay rule). The daemon's Host allowlist is `CSB_WEB_ALLOWED_HOSTS=csb.jerome.cloudns.asia`; loopback `Host` names are always allowed.

## Deploy

Run from this directory. The systemd unit is a **user** unit, so it is symlinked into `~/.config/systemd/user/` (this directory is the unit's single source of truth; `systemctl --user daemon-reload` after unit edits, no restart needed for code-only changes in the bridge checkout).

```bash
mkdir -p ~/.config/systemd/user
ln -sf /home/ubuntu/jerome/docker-gitops/vps_oracle/host-native/claude-session-bridge/systemd/claude-session-bridge.service ~/.config/systemd/user/
sudo loginctl enable-linger ubuntu   # keep the user manager (and daemon) running at boot / after logout
systemctl --user daemon-reload
systemctl --user enable --now claude-session-bridge.service
```

Firewall rule (edit `../host-firewall/host-firewall.sh`, commit, deploy the copy as that README says):

```bash
sudo cp /home/ubuntu/jerome/docker-gitops/vps_oracle/host-native/host-firewall/host-firewall.sh /usr/local/sbin/
sudo /usr/local/sbin/host-firewall.sh
```

NPM proxy host (once; the script handles cert, access list and SSL verification):

```bash
cd /home/ubuntu/jerome/docker-gitops/vps_oracle/compose/npm
./add-proxy-host.sh csb.jerome.cloudns.asia 172.19.0.1 3888 self-only-and-auth
```

The wrapper setting is changed in `vps_oracle/dotfiles/vscode/machine-settings.json` (already symlinked to `~/.vscode-server/data/Machine/settings.json`); new VS Code extension sessions pick it up automatically. `CSB_DAEMON_AUTOSTART=0` stops the wrapper from auto-spawning a competing unmanaged daemon when systemd owns it.

## Verify

```bash
systemctl --user status claude-session-bridge.service
tail -n 20 ~/.local/state/claude-session-bridge/daemon.log     # expect daemon_start ... web=172.19.0.1:3888
# daemon web directly, with the external Host NPM forwards (the Host allowlist is
# checked on /api/* — the static "/" page answers 200 for any Host):
curl -sS -o /dev/null -w '%{http_code}\n' -H 'Host: csb.jerome.cloudns.asia' http://172.19.0.1:3888/api/sessions   # 200
curl -sS -o /dev/null -w '%{http_code}\n' -H 'Host: evil.example' http://172.19.0.1:3888/api/sessions               # 403
# through NPM (between access list + basic auth, expect 401 when not authenticated):
curl -sS -o /dev/null -w '%{http_code}\n' https://csb.jerome.cloudns.asia/
docker exec npm nginx -t
```

## Operations

```bash
systemctl --user status claude-session-bridge.service
systemctl --user restart claude-session-bridge.service   # SIGTERM sends SIGTERM to every Claude worker
systemctl --user stop claude-session-bridge.service
journalctl --user -u claude-session-bridge.service -n 50 --no-pager
```

**Restarting the daemon ends all live bridge sessions** (see the bridge's `docs/deployment.md` §7): workers receive SIGTERM and sessions are not re-adopted; the extension resumes from the local Claude transcript afterwards (`/bgs on` needed again for web visibility). Restart it when no bridge sessions are active. The daemon log lives at `~/.local/state/claude-session-bridge/daemon.log` (redacted; 5 MiB active + 3 rotated files, mode 0600).

The daemon needs no router credentials — worker environment (`ANTHROPIC_BASE_URL` / `ANTHROPIC_AUTH_TOKEN` from direnv) arrives from the extension-attached wrapper on each session.

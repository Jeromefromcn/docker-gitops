# docker-gitops

Central management of the Docker Compose configurations running on all servers, as the single source of truth.

## Directory structure

```
docker-gitops/
├── vps_oracle/                    # Oracle Cloud VPS — where this repo actually runs
│   ├── compose/                   # docker compose stacks; each subdirectory is that stack's working dir
│   │   ├── npm/                   #   Nginx Proxy Manager — the only host 80/443 entry point
│   │   ├── monitoring/            #   Prometheus + Grafana + node-exporter + blackbox-exporter
│   │   ├── homepage/              #   dashboard
│   │   ├── portainer/             #   docker container management
│   │   ├── 3x-ui/                 #   VLESS+Reality node (raw TCP 39876)
│   │   ├── ccr/                   #   Claude Code Router
│   │   ├── switchboard/           #   config-driven provider/account switch framework
│   │   ├── trilium/               #   notes
│   │   ├── vikunja/               #   to-do (vikunja + notify-relay)
│   │   ├── apprise/               #   notification routing
│   │   ├── minio/                 #   shared object storage
│   │   ├── postgres/              #   shared postgres
│   │   ├── redis/                 #   shared redis (ACL users)
│   │   ├── elasticsearch/         #   shared elasticsearch (per-app users/roles)
│   │   └── ollama/                #   shared ollama (embedding models, no auth)
│   ├── host-native/               # systemd services on the host itself (not containers)
│   │   ├── inspector/             #   the inspection engine (systemd timer); owns no checks
│   │   ├── host-firewall/         #   hand-written iptables rules
│   │   ├── npm-nodeport-relay/    #   TCP relay so NPM reaches the k3s NodePort
│   │   ├── claude-session-bridge/ #   systemd user unit + deploy config for the claude-session-bridge daemon
│   ├── inspector-checks/          #   checks about vps_oracle (run by the engine above)
│   ├── dotfiles/                  # host-local config, symlinked into the repo
│   └── tofu/                      # OpenTofu brownfield adoption of the OCI network
├── vps_gcp/                       # GCP free-tier e2-micro (practice instance, stopped since 2026-10-29)
│   └── tofu/                      # OpenTofu greenfield lifecycle practice
├── vps_oracle2/                   # second, separate OCI tenancy — Always Free A1.Flex (2 OCPU/12GB)
│   ├── compose/                   #   node-exporter, glances, portainer-agent, sillytavern, plans (run via `docker --context oracle2`)
│   ├── inspector-checks/          #   checks about vps-oracle2 (reached over SSH)
│   └── tofu/                      # OpenTofu full-control adoption (network import + instance created by tofu)
├── k3s/                           # the k3s cluster spanning hosts (always via ArgoCD GitOps): server on vps_oracle, vps-oracle2 as agent
├── tailscale/                     # tailnet ACL policy, applied by GitOps (see tailscale/README.md)
├── demo-site/                     # docs/demo/ rendered as a web page on GitHub Pages (see demo-site/README.md)
├── docs/                          # history & design archives: incidents/, misc/, deployment-topology/, superpowers/
├── .claude/                       # rules/ + skills/ (loaded automatically), agents/, hooks/
└── .github/                       # CI: repo-conventions check, image build/sign, tailscale ACL apply
```

Besides `compose/`, a `<host>/` may also contain other subdirectories that are not managed by docker compose: `tofu/` (OpenTofu IaC — `vps_oracle/tofu/` brownfield adoption of the OCI network, `vps_gcp/tofu/` greenfield lifecycle practice; governed by `.claude/rules/tofu-conventions.md`), `dotfiles/` (symlinked local-machine configuration; see `vps_oracle/dotfiles/README.md`), `host-native/` (explained below), and `inspector-checks/` — inspection checks **about that host**, discovered and run by the vps_oracle inspector engine. Every inspection target has one, including vps_oracle itself and the k3s cluster, because the tree a check lives in is exactly what decides which machine the report attributes its findings to. See `vps_oracle/inspector-checks/README.md`, `vps_oracle2/inspector-checks/README.md`. Each follows its own conventions; see the corresponding subdirectory's README.

Components that span hosts live at the repo root instead of under a `<host>/`: `k3s/` (one cluster whose server runs on vps_oracle and whose agent is vps-oracle2; managed by ArgoCD GitOps — changes go through git push + ArgoCD sync, not manual commands; see `k3s/README.md`) and `tailscale/` (the tailnet ACL). The same rule gives the k3s cluster its own check tree, `k3s/inspector-checks/`.

Every VPS in this repo is expected to join the same Tailscale mesh VPN (installed natively on the host, not containerized) so hosts reach each other over private tailscale IPs instead of the public internet — see `docs/misc/2026-09-13-oracle-gcp-tailscale-mesh-vpn.md` for the oracle↔gcp setup this was first built for.

The tailnet ACL is GitOps-managed: [`tailscale/policy.hujson`](tailscale/policy.hujson) is applied by CI on push to `main` (see [`tailscale/README.md`](tailscale/README.md)), so edit the file, never the admin console. Every node is tagged. `tag:oracle-hub` (vps_oracle) reaches both spokes (`tag:oracle2`, `tag:gcp-lab`) on all ports; the only traffic a spoke may initiate is vps-oracle2's k3s agent traffic toward the hub (tcp 6443, udp 8472, tcp 4240, icmp). The file's `tests` pin these boundaries, and a spoke must never be given `tag:oracle-hub` (it would inherit the hub's access to the other spokes).

## host-native (systemd services running directly on the host)

Each subdirectory under `vps_oracle/host-native/` corresponds to a service that doesn't fit in docker compose — it needs to touch the host namespace, a user home such as `~/.claude`, iptables, or similar — so it runs as a persistent systemd unit, and the unit file plus the source code (or a third-party package's deploy config) are checked into this repo:

| Subdirectory | What it is |
|---|---|
| [`inspector/`](vps_oracle/host-native/inspector/README.md) | the inspection **engine** — host-native bash, triggered by a systemd timer daily at 09:00/21:00. It owns no checks: it globs every `<repo>/*/inspector-checks/` tree, runs them, and sends one English Telegram report per run grouped by instance. Checks detect and clean up stray VS Code/Claude session process trees, accumulated `.vscode-server` directories, docker leftovers, k3s problems and more; each tree's README lists its own. See the [design doc](docs/superpowers/specs/2026-08-15-vps-oracle-inspector-design.md) for the background (self-protection rules, auto/alert tiers) |
| [`host-firewall/`](vps_oracle/host-native/host-firewall/README.md) | the single source of truth for the hand-written iptables rules, applied as a systemd oneshot at boot |
| [`npm-nodeport-relay/`](vps_oracle/host-native/npm-nodeport-relay/README.md) | a TCP relay in the host netns that lets NPM (a docker container) reach the k3s NodePort that only the host can reach |
| [`claude-session-bridge/`](vps_oracle/host-native/claude-session-bridge/README.md) | deployment for the [claude-session-bridge](https://github.com/Jeromefromcn/claude-session-bridge) daemon (source checked out separately at `~/jerome/claude-session-bridge`): systemd **user** unit wrapping the local Claude Code session daemon + its phone web UI, reverse-proxied by NPM at `csb.jerome.cloudns.asia`; the VS Code wrapper setting lives in `dotfiles/vscode/machine-settings.json` |

## k3s (cloud-native experiment platform, in progress)

`k3s/` is a multi-phase project that replicates a cloud-native dev/ops experiment platform on the same machine using K3s — the goal is to migrate compose stacks to k8s **service by service**, keeping the public domain/port unchanged and deciding per-service whether the compose deployment stays or goes, not to replace the whole existing architecture. See the [K3s cloud-native platform roadmap](docs/superpowers/specs/2026-08-05-k3s-cloud-native-platform-roadmap.md) for the full background and the phase breakdown (A cluster foundation → B GitOps bootstrap → C migration template → D remaining services migration → E supply chain security → F multi-environment lanes → G service mesh → H compose decommission assessment), the [service-mesh capability roadmap](docs/superpowers/specs/2026-08-19-k3s-mesh-capabilities-roadmap.md) for the follow-on phases (I traffic resilience → J authorization → K observability → L rate limiting), and [`k3s/README.md`](k3s/README.md) for each phase's install/ops details.

As of now (phases A–E and F+G complete, H not started; the follow-on service-mesh phases I–L complete): the cluster foundation (K3s + Cilium + local-path storage) and the ArgoCD app-of-apps GitOps loop remain on k3s; `homepage`/`trilium`/`dify`/`vikunja`/`apprise`/`llm` (llama-cpp/open-webui) — i.e. every service migrated in phase C+D — were assessed on 2026-08-18 and migrated back to compose (`llm` was later removed entirely, 2026-09-24) (see [migration plan one](docs/superpowers/plans/2026-08-18-k3s-to-compose-migration.md) and [migration plan two](docs/superpowers/plans/2026-08-18-k3s-to-compose-migration-part2.md)). Four k3s-native namespaces stay on k3s: `lab-environment` (demo-on-demand since 2026-12-07, scheduled onto the vps-oracle2 agent node) and `headlamp` (see their sections below), `pr-lanes` (added in phase F+G and driven by the Istio Ambient service mesh — `hello-frontend`/`hello-backend`, a PR-preview-lane practice environment that replaces the retired `placeholder-hello`; see the "Istio Ambient / PR Lanes" section of [`k3s/README.md`](k3s/README.md) for the mechanism), and `mesh-observability` (added in phase K — Loki + Jaeger + Promtail for PR-lane metrics/logs/tracing, queried through compose's Grafana — this Jaeger is the only main Jaeger; compose runs none of its own, and its UI is reverse-proxied at `jaeger.jerome.cloudns.asia`). Every other service still runs under `<host>/compose/`; see "Services that will not migrate to k3s" below.

### Services that will not migrate to k3s

The following services were assessed and decided to stay on compose, not queued for any migration phase:

| Service | Why it stays |
|---|---|
| `npm` | It is the anchor for the "public domain/port stay unchanged" migration promise — every A~D migration is "get it working on k3s first, then change the NPM forwarding rule", so NPM itself can't be changing at the same time, or you'd be moving the anchor and the thing it pins simultaneously, compounding the risk. And NPM's "migration" might in practice mean replacing it with a k8s-native ingress + cert-manager rather than containerizing NPM itself — but that judgement only has a basis after phase D is fully migrated and stable. Deliberately left for phase H assessment |
| `portainer` | it manages **all** docker containers on the host by reading/writing the docker socket (including two projects not managed by this repo). k3s uses containerd, not docker, so portainer can't see pods — moving this container into k3s is pointless; an equivalent visual panel on the k8s side should use a k8s-native solution (the ArgoCD UI already is one) rather than migrating portainer itself |
| `monitoring` (prometheus/node-exporter/blackbox-exporter/grafana) | node-exporter reads the host's `/proc`/`/sys` via a bind mount and monitors **the host itself**; blackbox-exporter probes the liveness of external endpoints. If this monitoring system were moved into k3s, an outage of the cluster itself would take the monitoring down with it, violating the observability principle that monitoring must be independent of what it monitors |
| `ccr` / `switchboard` | CCR's consumer is the `claude` CLI process running on **the host itself** (not a container), which can't use the docker network, so CCR exceptionally publishes its port and deliberately binds `127.0.0.1` to avoid external exposure (see `docs/superpowers/specs/2026-08-09-claude-provider-group-switch-design.md`). The same logic holds under k3s: k3s's pod network is equally "external" to a host process, so you'd either expose a NodePort and give up the `127.0.0.1`-only isolation or stay on the host layer — architecturally it doesn't suit migration, independent of any risk assessment. switchboard is CCR's companion switch (now generalized into a config-driven switch framework, of which jerome-ccr/bridget-ccr are just two switches), same reasoning |
| `3x-ui` | 39876 is a raw VLESS+Reality TCP that clients connect to directly, not over an HTTP reverse proxy, and it has a real fault history (see `docs/incidents/2026-07-24-3x-ui-vless-unreachable.md`). The compose deployment also has a key design: a pinned static IP (`172.19.0.2`) plus xray's own DNS hosts override keeps the "reach self-hosted services back through the VLESS tunnel" traffic inside the docker `proxy` network, going straight to NPM without leaving the host or being SNATed — and NPM's access list whitelists exactly this static IP. k3s's pod network (Cilium) and the docker bridge are two separate networks, so migration would break this internal direct path and require rebuilding it (e.g. whitelisting the node IP instead); on top of that, any k8s approach (widening the NodePort range requires restarting k3s, hostNetwork conflicts with future PSS/Kyverno) would touch a well-running production port — the risk/reward is lopsided, so it is **not migrating for now** |

## How things are worked on

The repo directory is itself the service's runtime directory — run compose commands directly in the corresponding compose directory:

```bash
cd ~/jerome/docker-gitops/<host>/compose/<compose> && docker compose up -d
```

Mounted volumes in the compose files uniformly use absolute paths (e.g. `/etc/x-ui/...`), so moving the working directory into the repo doesn't affect where the container data lives.

Some compose stacks have their own README (recording stack-specific steps/gotchas) — check for one before entering a directory: [`ccr/README.md`](vps_oracle/compose/ccr/README.md), [`sillytavern/README.md`](vps_oracle2/compose/sillytavern/README.md) (runs on vps_oracle2), [`npm/README.md`](vps_oracle/compose/npm/README.md), [`postgres/README.md`](vps_oracle/compose/postgres/README.md), [`redis/README.md`](vps_oracle/compose/redis/README.md), [`elasticsearch/README.md`](vps_oracle/compose/elasticsearch/README.md), [`ollama/README.md`](vps_oracle/compose/ollama/README.md), [`switchboard/README.md`](vps_oracle/compose/switchboard/README.md).

## Adding a service

See [`.claude/skills/add-service/SKILL.md`](.claude/skills/add-service/SKILL.md) for the full flow (build stack → prod/dev pools for shared resources → start → NPM reverse proxy → homepage card → commit, with a closing self-check list).

## Wiring a service into the NPM reverse proxy

See [`.claude/skills/npm-proxy-host/SKILL.md`](.claude/skills/npm-proxy-host/SKILL.md) for the full flow — the field tables for the Details/SSL tabs, the [`add-proxy-host.sh`](vps_oracle/compose/npm/add-proxy-host.sh) script usage, and three gotchas that all **fail silently** (the SSL toggle resetting itself after save, having to enter the host's internal IP rather than a hostname when reverse-proxying to a k3s NodePort, and the API writing `locations` into the database without re-rendering the on-disk config).

**The most critical one is repeated here**: avoid Custom Locations whenever possible. Normal forwarding puts the upstream hostname in a variable and resolves it per-request, so a missing backend only breaks that one site; but **every Custom Location bakes the hostname into `proxy_pass`**, and a literal upstream must resolve successfully at config load time or nginx refuses to start with `[emerg]` — **taking down all reverse-proxied sites at once**. A running nginx shows no anomaly; it only explodes at the next cold start (host reboot, `docker compose up -d`, image upgrade). This is exactly how it blew up during a 2026-08-21 NPM upgrade — full-site outage of about 90 seconds. Prefer letting each service's own nginx/gateway handle path-based routing; when stopping a stack, disable its proxy host at the same time.

## Adding a homepage card for a new service

homepage was migrated back from k3s to compose on 2026-08-18 (see the "k3s" section above); its config source file is **`vps_oracle/compose/homepage/config/services.yaml`**. See step 5 of [`.claude/skills/add-service/SKILL.md`](.claude/skills/add-service/SKILL.md) for the card format, icon naming rules, and the exception that security-sensitive services (such as 3x-ui) don't get a card. After editing, run `cd vps_oracle/compose/homepage && docker compose up -d` to apply it directly — no push/ArgoCD needed.

## Wiring Telegram notifications for a Vikunja project (via vikunja-notify-relay + Apprise)

Vikunja's task events (assignment/reminder-due/overdue/completion) are forwarded over webhook to `vikunja-notify-relay` (the second service in the `vps_oracle/compose/vikunja` stack, which composes a message carrying the project name / task title / task hyperlink), and then to `apprise`, which routes by Vikunja account to each account's own Telegram (one target per account, not a shared one). See [`docs/2026-08-03-vikunja-apprise-telegram-webhooks.md`](docs/2026-08-03-vikunja-apprise-telegram-webhooks.md) for the mechanism, the known limitations (no true global webhook), and the script usage for adding webhooks to a new project. Relay code: [`vps_oracle/compose/vikunja/notify-relay/`](vps_oracle/compose/vikunja/notify-relay/); registration script: [`vps_oracle/compose/vikunja/register-telegram-webhooks.sh`](vps_oracle/compose/vikunja/register-telegram-webhooks.sh).

## Conventions

The conventions for authoring compose files — timezone (including the tzdata silently-falls-back-to-UTC gotcha), log size limits, minimal port exposure, least privilege, restart policy, network isolation and static-IP registry, and English for outward-facing content — are maintained in one place: [`.claude/rules/compose-conventions.md`](.claude/rules/compose-conventions.md). That file is the single authority; humans and Claude read the same one.

Three other rule files: k3s/ArgoCD change discipline is in [`.claude/rules/k3s-gitops.md`](.claude/rules/k3s-gitops.md), OpenTofu adoption/free-tier/version red-lines in [`.claude/rules/tofu-conventions.md`](.claude/rules/tofu-conventions.md), and which layer a piece of documentation belongs in is in [`.claude/rules/docs-layout.md`](.claude/rules/docs-layout.md).

## Host list

| Host | Description | Details |
|---|---|---|
| vps_oracle | Oracle Cloud VPS | [vps_oracle/README.md](vps_oracle/README.md) |
| vps_gcp | GCP free-tier e2-micro, **stopped long-term since 2026-10-29** (only `tofu/` IaC remains; its compose stacks and inspector checks were removed, `plans` moved to vps_oracle2) | [vps_gcp/README.md](vps_gcp/README.md) |
| vps_oracle2 | second OCI tenancy, Always Free A1.Flex (managed: `tofu/`, `compose/` incl. sillytavern and plans, `inspector-checks/`; reachable over tailscale only) | [vps_oracle2/README.md](vps_oracle2/README.md) |

Other background/history material (incident records, design archives, etc., not required daily reading) is in [`docs/README.md`](docs/README.md).
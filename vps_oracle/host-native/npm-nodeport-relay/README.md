# npm-nodeport-relay — host-netns relay so NPM can reach k3s NodePorts

## Why this exists

Incident 2026-08-19 (full writeup: [docs/incidents/2026-08-19-npm-to-k3s-nodeport-outage.md](../../../docs/incidents/2026-08-19-npm-to-k3s-nodeport-outage.md)):
NPM's proxy_host confs target `10.0.0.95:<NodePort>` directly (e.g.
`headlamp.jerome.cloudns.asia` → `10.0.0.95:30098`). This only ever worked
because Cilium's socket-LB, before phase F+G, redirected *any* process's
`connect()` call on this node — Docker containers included — straight to the
backend Pod IP before a packet was ever built, invisibly bypassing normal
routing/firewall. Phase F+G scoped that redirect to the host network
namespace only (`socketLB.hostNamespaceOnly: true`, required for istio-cni's
ambient mesh routing — do not revert). Docker containers (NPM's own `proxy`
bridge network) are a different netns, so they lost the redirect.

Without socket-LB, a container-originated packet to `10.0.0.95:<NodePort>`
gets delivered locally (kernel routing: `10.0.0.95` is a local address on
`enp0s6`) but there is no real listening socket there for Cilium's virtual
NodePort service, and it never transits `enp0s6`'s ingress hook either (it's
routed locally, not arriving off the wire) — so Cilium's other NodePort path
(eBPF on the physical device, for genuinely external traffic) never sees it
either. Confirmed empirically: a plain `socat` test listener bound to a
non-NodePort port on the host had the exact same failure, and only started
working once (a) the host firewall explicitly allowed the docker `proxy`
network to reach it, and (b) something was actually listening in the host's
own network namespace.

This relay is that "something." It runs *in the host netns*, so its own
outbound leg (`TCP:127.0.0.1:<port>`) is a normal host-netns `connect()` —
exactly the case socket-LB still covers — and gets redirected to the correct
backend Pod. NPM's confs need no changes: it keeps hitting
`10.0.0.95:<NodePort>` as before, now landing on this relay instead of a
black hole.

This also requires the host firewall to admit the docker `proxy` network to
the k3s NodePort range — see the `2026-08-19` rule in
[`../host-firewall/host-firewall.sh`](../host-firewall/host-firewall.sh).
Both parts are needed; neither alone is sufficient.

## Port inventory

One systemd instance per NodePort that a Docker-bridge container on this
host currently targets. Originally that meant only NPM's proxy_host confs;
as of Phase K (mesh observability, 2026-08-24) it also covers compose's
`prometheus`/`grafana` containers (`vps_oracle/compose/monitoring/`), which
hit the exact same black hole the 2026-08-19 incident describes — Docker
bridge containers, not NPM specifically, are what this relay actually
serves. For the NPM rows, regenerate with
`docker exec npm grep -r 'set \$port' /data/nginx/proxy_host/*.conf`; the
compose rows come from that project's `prometheus.yml` scrape jobs and
Grafana datasource files instead.

| Port | Service | Consumer |
|---|---|---|
| 30090 | argocd-server | NPM proxy_host: argocd.jerome.cloudns.asia |
| 30092 | consul (lab-environment) | none since 2026-12-07 (NPM → oracle2 compose lab) |
| 30094 | grafana (lab-environment) | none since 2026-12-07 (NPM → oracle2 compose lab) |
| 30095 | jaeger (lab-environment) | none since 2026-12-07 (NPM → oracle2 compose lab) |
| 30097 | api-gateway (lab-environment) | none since 2026-12-07 (NPM → oracle2 compose lab) |
| 30098 | headlamp | NPM proxy_host: headlamp.jerome.cloudns.asia |
| 30110 | istiod-metrics (istio-system) | compose Prometheus scrape job `istiod` (`vps_oracle/compose/monitoring/prometheus/prometheus.yml`) |
| 30111 | ztunnel-metrics (istio-system) | compose Prometheus scrape job `ztunnel` (same file) |
| 30112 | waypoint-metrics (pr-lanes) | compose Prometheus scrape job `waypoint` (same file) |
| 30113 | loki (mesh-observability) | compose Grafana datasource `Loki` (`vps_oracle/compose/monitoring/grafana/provisioning/datasources/loki.yml`) |
| 30114 | jaeger-query (mesh-observability) | compose Grafana datasource `Jaeger` (`vps_oracle/compose/monitoring/grafana/provisioning/datasources/jaeger.yml`) |
| 30115 | kube-state-metrics (kube-system) | compose Prometheus scrape job `kube_state_metrics` (`vps_oracle/compose/monitoring/prometheus/prometheus.yml`) |
| 30116 | jaeger-otlp gRPC (mesh-observability) | compose services sending traces over OTLP/gRPC (`10.0.0.95:30116`) |
| 30117 | jaeger-otlp HTTP (mesh-observability) | compose services sending traces over OTLP/HTTP (`OTEL_EXPORTER_OTLP_ENDPOINT=http://10.0.0.95:30117`) |

The four `*.lab.jerome.cloudns.asia` NPM hosts (consul/grafana/jaeger/api)
were repointed on 2026-12-07 to the compose lab on vps-oracle2 over
tailscale (`100.100.140.33`, ports 8600/3100/16786/180), so nothing currently
targets the 30092/30094/30095/30097 relays. They are still tied to the lab
lifecycle — `k3s/apps/lab-environment/demo/demo-down` stops them, and
`demo-up` starts them once the lab's Services exist again — so a demo that
wants those URLs must repoint the NPM hosts back to `10.0.0.95:3009x` first.

A relay's outbound leg is `connect(127.0.0.1:<port>)`, which only escapes the
loopback stack because Cilium's socket-LB rewrites it to the backend Pod.
With no Service there is no rewrite, so before 2026-12-07 that connection
reached the relay's own `*:<port>` listener, forked, and repeated — a
self-sustaining fork loop (on that day `nodeport-relay@30094` and `@30097`
burned ~2.9 of 4 cores and filled 26k ephemeral ports with TIME-WAIT minutes
after a lab teardown). The `range=[::ffff:172.19.0.0]/112` option now refuses
the loopback leg — and any non-proxy source — before a child is forked, so
that state is no longer dangerous. The lab instances are still tied to the
lab lifecycle so an idle listener does not sit on the port.

`TCP6-LISTEN` and the IPv4-mapped range are deliberate. An AF_INET bind to an
active NodePort fails with `EADDRINUSE` — Cilium's socket-LB bind hook owns
that address while the Service exists — so a `TCP4-LISTEN` (or
`bind=10.0.0.95`) listener crash-loops. `TCP-LISTEN`/`TCP6-LISTEN` produce
the AF_INET6 dual-stack socket the relay has always used, which the hook
leaves alone. `range=[::ffff:172.19.0.0]/112` is the IPv4-mapped spelling of
`172.19.0.0/16`, the docker `proxy` network and the only source the host
firewall admits to NodePorts; IPv4 peers appear to this socket as
`::ffff:a.b.c.d`, and loopback (`::ffff:127.0.0.1`) is refused at accept
time.

Do **not** "fix" the loop by binding to `10.0.0.95`: that is an AF_INET bind
to the Service frontend and fails with `EADDRINUSE` whenever the Service
exists, crash-looping every live relay.

**When adding a new NPM proxy_host, compose Prometheus scrape job, or
Grafana datasource that targets a k3s NodePort**, enable a new instance for
that port (see Install below) — otherwise it'll hit the same black hole
this incident was about.

## Install

```bash
sudo cp nodeport-relay@.service /etc/systemd/system/
sudo systemctl daemon-reload
for p in 30090 30092 30094 30095 30097 30098 30110 30111 30112 30113 30114 30115 30116 30117; do
  sudo systemctl enable --now nodeport-relay@$p.service
done
```

## Verify

```bash
systemctl status 'nodeport-relay@*.service'
docker exec npm curl -sS -o /dev/null -w '%{http_code}\n' http://10.0.0.95:30098/   # expect 200
```

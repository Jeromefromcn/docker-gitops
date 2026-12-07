# An unbacked NodePort relay forwarded to itself and fork-looped the host after a lab teardown

- Date: 2026-12-07
- Environment: vps_oracle (4 vCPU, k3s server with Cilium `socketLB.hostNamespaceOnly`), `nodeport-relay@.service` (socat 1.8.0.0), `lab-environment` demo teardown
- Symptom: sustained load 11–26 on 4 cores, ~70% CPU in kernel time, CPU PSI `some` ~68%, ~1,000 `socat` processes
- Fix: the relay now listens with `TCP6-LISTEN` + `range=[::ffff:172.19.0.0]/112`, so a loopback self-connection is refused before a fork; the four lab relays are also stopped/started with `demo-down`/`demo-up`

---

## 1. Conclusion first

**The root cause is the host-native NodePort relay, not docker or k3s.** Each relay runs
`socat TCP-LISTEN:<port>,fork,reuseaddr TCP:127.0.0.1:<port>`: its outbound leg is a
host-netns `connect(127.0.0.1:<port>)`, which only works because Cilium's socket-LB
rewrites it to the backend Pod. The lab teardown deleted the NodePort `Service` for
30094 (grafana) and 30097 (ingress/api), so there was nothing to rewrite to; the
connection landed on the relay's own wildcard listener, forked, and repeated. Minutes
after the teardown, the two relays burned ~2.9 of 4 cores (95% kernel time) and filled
26k ephemeral ports with TIME-WAIT.

The durable fix is not to bind elsewhere (that fails, see §4) but to filter the source:
the relay now accepts only the docker `proxy` network and refuses loopback before
forking.

## 2. Evidence chain

Host-wide CPU was kernel-side contention, not IO:

```
11:09:57  load average: 11.09, 12.33, 12.68      nproc = 4
%Cpu(s): 19.5 us, 69.5 sy, 0.0 ni, 7.3 id, 0.0 wa, 0.0 hi, 3.7 si
/proc/pressure/cpu   some avg10=67.14 avg60=68.19 avg300=68.13
/proc/pressure/io    some avg10=0.58  avg60=1.01  avg300=0.88
```

Lifetime-averaged `ps --sort=-pcpu` was misleading; a live `top -bn2` delta showed the
only real consumers:

```
44.2%  socat  TCP-LISTEN:30097,fork,reuseaddr TCP:127.0.0.1:30097
21.8%  socat  TCP-LISTEN:30094,fork,reuseaddr TCP:127.0.0.1:30094
 9.7%  k3s server
```

cgroup accounting isolated it to the relay slice:

```
/sys/fs/cgroup/system.slice/system-nodeport\x2drelay.slice/cpu.stat, 5 s delta
14.33 s CPU = 2.87 cores (72% of the machine), 2.71 cores system time
tasks in slice: 1105–1169
```

Per-unit CPU since boot showed exactly which ports were looping:

| unit | NodePort | Service present? | CPU since boot |
|---|---|---|---|
| `nodeport-relay@30090` | argocd | yes | 116 s |
| `nodeport-relay@30092` | consul | no | 0.0 s |
| `nodeport-relay@30094` | grafana | no | 28,425 s (~7.9 h) |
| `nodeport-relay@30095` | jaeger | no | 0.0 s |
| `nodeport-relay@30097` | ingress/api | no | 67,349 s (~18.7 h) |

No lab `Service` existed, and no lab namespace:

```
$ kubectl get svc -A | grep -i nodeport    # 30092/30094/30095/30097 absent
$ kubectl get ns lab-environment           # not found
```

Nothing external was feeding it — the loop was self-sustaining:

```
$ ss -ltnp | grep -E ':3009[47]'
LISTEN 0 5 *:30094   LISTEN 2 5 *:30097
$ ss -tn | grep -E ':3009[47]' | grep -v 127.0.0.1
(no output)                                  # zero non-loopback clients
```

Process and socket counts confirmed the storm:

```
socat processes: 1,280 → 979 (57–73% of all tasks on the host)
TIME-WAIT on the two ports: 26,456 (99.3% of the host's 26,650)
ephemeral range 32768–60999: ~94% consumed
```

Onset matched the teardown, not any external event:

```
nodeport-relay@30097  first line: 2026-12-07T02:04:40+08:00
nodeport-relay@30094  first line: 2026-12-07T02:14:10+08:00
teardown commits: 01:20:51, 01:40:59, 01:51:49, 01:55:18
```

30092 (consul) and 30095 (jaeger) were equally unbacked but had 0.0 s CPU and no
children: nothing ever connected to them. 30094/30097 are the two ports NPM's
`grafana.lab` / `api.lab` proxy_hosts target, which seeded the loop.

Containers and pods were innocent: `docker stats` top was 1.3%, and
`kubectl top pods -A` summed to ~100m of 4,000m.

## 3. Root cause

The relay exists because a Docker-bridge container's `connect(10.0.0.95:<NodePort>)` is
routed locally and never transits Cilium's NodePort eBPF path. The fix is a host-netns
listener whose own outbound leg is `connect(127.0.0.1:<NodePort>)` — a host-netns
connect, which socket-LB still rewrites to the backend Pod (see
[2026-08-19](2026-08-19-npm-to-k3s-nodeport-outage.md)).

That makes the relay correct only **while a Service exists**. With the Service pruned,
socket-LB has no rewrite to apply, the `127.0.0.1:<port>` connection stays on loopback,
and the wildcard listener (`*:<port>`) accepts it. `fork` turns every accepted
connection into a child that opens another one, so the loop is self-sustaining after a
single seed connection. Kernel time dominates because each iteration is a socket
accept/connect/fork/close cycle.

The `README.md` assumption that an unbacked lab hostname "just returns 502" was wrong:
there is no listener to return 502 — the relay accepts and loops.

## 4. Fix

**Immediate mitigation** (nothing was serving those ports; the lab was already down):

```bash
sudo systemctl stop nodeport-relay@30094.service nodeport-relay@30097.service
# then the other two lab ports, 30092 and 30095, for the same reason
```

1-minute load fell 13.30 → 1.09 in ~100 s; `socat` 1,089 → 13; TIME-WAIT 28,201 → 0.
`restart` is explicitly wrong here — the unit is not stuck, so it re-enters the loop.

**Lifecycle**: `demo-down` now stops the four lab relays before deleting anything, and
`demo-up` starts them once ArgoCD is `Synced/Healthy` (commit `591018e`), so an idle
listener does not sit on the port while the lab is off.

**Durable guard** — what did *not* work first:

- `bind=10.0.0.95` fails with `bind(5, {AF=2 10.0.0.95:30090}): Address already in use`
  whenever the NodePort Service exists, though `/proc/net/tcp` shows no socket there.
- `TCP4-LISTEN` fails the same way even on `0.0.0.0`.
- `TCP6-LISTEN` (and the original `TCP-LISTEN`, which is AF_INET6 dual-stack) binds
  fine. This is Cilium's socket-LB **bind** hook: it owns AF_INET binds to an active
  NodePort frontend, but not the dual-stack v6 socket the relay had always used.

So the relay keeps its AF_INET6 listener and filters by source instead:

```
ExecStart=/usr/bin/socat TCP6-LISTEN:%i,fork,reuseaddr,range=[::ffff:172.19.0.0]/112 TCP:127.0.0.1:%i
```

`172.19.0.0/16` is the docker `proxy` network and the only source `host-firewall.sh`
admits to NodePorts; IPv4 peers appear to the v6 socket as `::ffff:a.b.c.d`. socat
evaluates `range` in the parent **before** forking, so the relay's own `127.0.0.1` leg
(and the host's `10.0.0.95`) is refused with no child created.

An inspector check,
[`nodeport-relay-loop.sh`](../../vps_oracle/inspector-checks/checks/nodeport-relay-loop.sh),
now alerts at 100 `socat` processes for one NodePort (normal: one parent per relay).

## 5. Verification

```
nodeport-relay@30090 active    *:30090        NPM -> argocd    200
nodeport-relay@30098 active    *:30098        NPM -> headlamp  200
30110–30115 active             all up in Prometheus
Grafana container -> 10.0.0.95:30114/        OK
host curl 127.0.0.1:30090/ and 10.0.0.95:30098/   200 / 200   (socket-LB path, no range effect)
```

Unbacked-port test with the lab down:

```
$ sudo systemctl start nodeport-relay@30094.service
$ sudo docker exec npm curl -sS http://10.0.0.95:30094/
curl: (52) Empty reply from server          # upstream refused, not a loop
socat total stayed ~10-14 (transient children only)
journal: socat W refusing connection from ... 127.0.0.1 ... due to range option
```

## 6. Leftovers / lessons

- The seed connection at 02:04:40 was not attributed (no non-loopback clients remained
  once the loop was self-sustaining). Prometheus's blackbox target for that port points
  at vps-oracle2 (100.100.140.33), not this host, so it was not the seed.
- While verifying, Loki's `/ready` on 30113 returned 503 with its pod `Running` (104 d,
  no recent restarts). Unrelated to this incident; not investigated here.
- Lesson: **a relay that forwards a port to itself depends on an external DNAT
  surviving.** Any "listen on X, reconnect to 127.0.0.1:X" design needs a guard for the
  no-backend state; without one, absence of the backend is the failure mode, not a 502.
- Lesson: **never bind a host socket to an active NodePort's own address.** Cilium's
  socket-LB bind hook makes AF_INET binds to the frontend fail with `EADDRINUSE`; only
  the AF_INET6 dual-stack socket survives.
- Biggest secondary risk was ephemeral-port exhaustion (~94% of 28k ports in TIME-WAIT),
  which would have broken unrelated outbound connections before CPU became visible.

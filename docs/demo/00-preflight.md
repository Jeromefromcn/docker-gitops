# 00 — Preflight

## Purpose
Start from a known-good lab so every later failure belongs to a scenario.

## Preconditions
On vps_oracle, repo root (`~/jerome/docker-gitops`), kubectl context `default`.
The lab is off by default; this page brings it up.

## Commands
```bash
# Bring the checkout up to date with origin/main
git pull --ff-only origin main

# Bring the lab up; expect "lab up" (applies the two demo manifests and waits
# for ArgoCD, the five Deployments and the API)
k3s/apps/lab-environment/demo/demo-up

# Verify the lab baseline; expect "baseline OK"
k3s/apps/lab-environment/demo/demo-baseline

# List lab pods that are not Running or Completed; expect only the header line
kubectl -n lab-environment get pods | grep -v -E 'Running|Completed'

# Check the three apps are Synced and Healthy
argocd app list --core | grep -E 'lab-environment|sealed-secrets|kube-state-metrics'
```

## Expected result
`lab up`; `baseline OK`; only the header line from the pod filter; the three
apps `Synced  Healthy`. Nothing pages while the lab is off: the host
monitoring stack's `Lab API Down` probe is gated on the namespace existing.

## Open the views
Every scenario is shown in these tools, so log in to each now:
- ArgoCD: <https://argocd.jerome.cloudns.asia>
- Grafana: <https://grafana.lab.jerome.cloudns.asia> (Lab Mesh Overview,
  Lab Business, Explore)
- Jaeger: <https://jaeger.lab.jerome.cloudns.asia>

> As of 2026-12-07 these `*.lab.jerome.cloudns.asia` hosts forward to the
> compose lab on vps-oracle2, not to this k3s demo. Before running a demo,
> repoint them to `10.0.0.95:30092/30094/30095/30097` — see the
> [relay README](../../vps_oracle/host-native/npm-nodeport-relay/README.md).

Each page lists the exact views it needs under "Before you start".

## Talking points
- The lab is production-shaped on purpose: 5 customers / 3 gateway
  replicas, Istio ambient with a waypoint, STRICT mTLS, least-privilege
  authorization, resident timeouts/retries/outlier detection.
- Baseline is checked, not assumed: chaos toggles, replica counts vs git,
  ArgoCD sync, the routing pin, leftover lanes or toxiproxy wiring, the
  rate limiter, and 30 s of generator traffic.

## Reset
Nothing to reset. Run `demo-baseline` again between scenarios whenever a
page's reset is in doubt.

# Lab Environment Demo-on-Demand

Date: 2026-12-06

## Context

- The k3s cluster is always-on and hosts ArgoCD, Cilium, Istio, the `pr-lanes`
  applications, `mesh-observability`, `headlamp`, `trivy`, `sl-ledger`, and the
  other applications. None of that changes.
- The `lab-environment` namespace has been always-on on `vps-oracle2` since
  2026-09-24. It was moved out of `replicas: 0` at that point.
- The `lab-environment` repo's compose path becomes the primary dev/eval
  environment; see
  `lab-environment: docs/superpowers/specs/2026-12-06-compose-primary-dev-environment-design.md`.
- The lab's Application is part of the always-on app-of-apps:
  `k3s/argocd/apps/root.yaml` -> `k3s/argocd/apps`.
- The `lab-lanes-appset.yaml` creates Applications in `lab-environment`. It
  cannot function while the namespace is absent, so it moves with the lab.

## Decision

Only the `lab-environment` application becomes demo-on-demand. The cluster and
every other application remain always-on.

Concretely:

- Move the lab Application and the lab lanes ApplicationSet out of
  `k3s/argocd/apps/`.
- Keep `k3s/apps/lab-environment/` as the demo bundle.
- Add a documented `demo-up` / `demo-down` procedure.
- Adjust always-on monitoring so the lab being down does not page.

## Scope

In scope:

- `k3s/argocd/apps/lab-environment.yaml`
- `k3s/argocd/apps/lab-lanes-appset.yaml`
- Lab-specific rules under
  `vps_oracle/compose/monitoring/grafana/provisioning/alerting/`
- Lab-specific inspector notes or tests that assume a running lab

Out of scope:

- The k3s cluster, ArgoCD, Cilium, Istio, the `pr-lanes` for `hello`,
  `mesh-observability`, `headlamp`, `trivy`, `sl-ledger`, and every other
  application.
- The lab manifests in `k3s/apps/lab-environment/k8s/`.
- The `lab-environment` repo's compose path.

## Design

### 1. ArgoCD

- Move `k3s/argocd/apps/lab-environment.yaml` to
  `k3s/apps/lab-environment/demo/argocd-app.yaml`.
- Move `k3s/argocd/apps/lab-lanes-appset.yaml` to
  `k3s/apps/lab-environment/demo/lab-lanes-appset.yaml`.
- The root Application's source path is `k3s/argocd/apps` and does not recurse.
  Files outside that directory are not managed by the app-of-apps. Verify with
  `kubectl get applications -n argocd` after the root sync.
- The lab Application has no `resources-finalizer`. Deleting the Application
  does not delete the namespace, so `demo-down` deletes the namespace
  explicitly.

### 2. Demo lifecycle

`demo-up`:

1. `kubectl apply -f k3s/apps/lab-environment/demo/argocd-app.yaml -f k3s/apps/lab-environment/demo/lab-lanes-appset.yaml`
   (both files: page 18's PR lanes need the ApplicationSet)
2. Wait for the ArgoCD sync and for the four business Deployments to be Ready.
3. Seed Consul KV once, from the `lab-environment` repo, with
   `CONSUL_HTTP_ADDR` pointing at the Consul NodePort (`30092`) or a
   port-forward. This is the existing step in
   `k3s/apps/lab-environment/README.md` section "After bringing it up: seed
   Consul KV (once)".
4. Run the demo.

`demo-down`:

1. `kubectl delete -f k3s/apps/lab-environment/demo/argocd-app.yaml -f k3s/apps/lab-environment/demo/lab-lanes-appset.yaml`
2. `kubectl delete namespace lab-environment`
3. Delete the lab's static PVs — `lab-environment-postgres` and
   `lab-environment-consul-data` (`k3s/apps/lab-environment/k8s/pv.yaml`).
   This is not conditional: deleting the namespace leaves both PVs
   `Released`, and a `Released` PV never rebinds, so the next `demo-up`
   would leave Postgres and Consul `Pending`. Only the PV objects go; the
   node directories under `/var/lib/lab-environment/` are retained.
4. Verify no lab pods or lab PVs remain.

Both commands must be documented in `k3s/apps/lab-environment/README.md` and,
if the demo site references them, in `docs/demo/`.

### 3. Monitoring

- Remove the always-on
  `lab-environment api-gateway ... not serving /api/vet/vets` probe rule from
  `vps_oracle/compose/monitoring/grafana/provisioning/alerting/probe-rules.yml`,
  or gate it on the namespace existing. Keep the check in the demo runbook.
  Gating needs `kube_namespace_created` added to the KSM `keep` allow-list in
  `vps_oracle/compose/monitoring/prometheus/prometheus.yml`; it is currently
  filtered out, so an ungated expression would silently never match.
- `k3s/inspector-checks/checks/k3s-capacity-pressure.sh` (not
  `vps_oracle/host-native/inspector/`) is scoped to `lab-environment`. An
  absent namespace lists as empty, so it already reports nothing; pin that
  with a test rather than changing the check.
- Re-check the cluster-wide rules in `k3s-rules.yml` for any remaining
  always-on expression that pages on the lab.

### 4. NPM

- The `*.lab.jerome.cloudns.asia` proxy hosts can stay. They return 502 while
  the lab is down.
- Mark them "demo-only; expected 502 when the lab is off" in
  `vps_oracle/host-native/npm-nodeport-relay/README.md`. No alert is attached.

### 5. CI

- The lab CI jobs (`lab-metrics-defaults`, `lab-demo-baseline`, `lab-lanes`)
  are static manifest and text checks. They do not need a live cluster. Keep
  them. The `k3s/argocd/apps/lab-lanes-appset.yaml` path trigger becomes
  stale; the existing `k3s/apps/lab-environment/**` glob already covers the
  new location, so the line is dropped, not rewritten.
- No new CI job is required for `demo-up` / `demo-down`.

## Acceptance

1. Default cluster state: no `lab-environment` namespace and no
   `lab-environment` Application in `kubectl get applications -n argocd`.
2. `demo-up` brings the lab up, the four business services are Ready, and the
   API responds.
3. `demo-down` removes the namespace and pods; no lab resources remain.
4. The rest of the cluster is unaffected: ArgoCD, Cilium, Istio, `pr-lanes`,
   `mesh-observability`, `headlamp` and `trivy` remain healthy.
5. No always-on alert fires while the lab is down.

## Risks

- Deleting the namespace stops Postgres but does **not** delete its data:
  the claim goes, the `Retain` PV's node directory survives, and `db-init`
  reseeds idempotently either way. Note this in the demo doc.
- The static PV may outlive the namespace. Document the cleanup.
- The lab lanes ApplicationSet must move with the lab; otherwise it keeps
  creating failing Applications when PR labels appear.
- NPM 502s are expected and must not be alerted.
- Re-adding the two Application manifests to `k3s/argocd/apps/` restores
  always-on behaviour. That is the rollback.

## Rollout

After the compose path and the MCP fallback are verified. This is the last step;
it must not precede a working compose eval loop.

## Rollback

Re-add the two Application manifests to `k3s/argocd/apps/`; the root app syncs
them back.

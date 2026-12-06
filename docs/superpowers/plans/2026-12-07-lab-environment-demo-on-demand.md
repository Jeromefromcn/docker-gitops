# Lab Environment Demo-on-Demand Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Only `lab-environment` leaves the always-on ArgoCD app-of-apps; `demo-up` / `demo-down` bring it up and tear it down, and no always-on alert pages while it is off.

**Architecture:** The lab's Application and the `lab-lanes` ApplicationSet move out of `k3s/argocd/apps/` (so `root` stops managing them) into `k3s/apps/lab-environment/demo/`, applied by two scripts. Compose's always-on monitoring keeps the lab API probe but gates it on the namespace's existence in kube-state-metrics; two cluster inspector checks stop treating an intentionally absent namespace as a fault.

**Tech Stack:** bash, `kubectl`, `jq`, Grafana file provisioning, Prometheus + kube-state-metrics, hermetic bash tests with kubectl/curl stubs, GitHub Actions.

**Spec:** [`docs/superpowers/specs/2026-12-06-lab-environment-demo-on-demand-design.md`](../specs/2026-12-06-lab-environment-demo-on-demand-design.md)

## Global Constraints

- Only the lab becomes demo-on-demand. The cluster, ArgoCD, Cilium, Istio, `pr-lanes`, `mesh-observability`, `headlamp`, `trivy`, `sl-ledger` and every other application stay always-on.
- Do not touch `k3s/apps/lab-environment/k8s/` or the `lab-environment` repo's compose path.
- Names and values used throughout: namespace `lab-environment`; static PVs `lab-environment-postgres` and `lab-environment-consul-data` (`/var/lib/lab-environment/{postgres,consul-data}`, reclaim policy `Retain`); Consul NodePort `30092`; ingress NodePort `30097` (path `/api/vet/vets`); the four business Deployments `api-gateway`, `customers-service`, `vets-service`, `visits-service`.
- Every push that touches `k3s/` is approved by the owner first. Commits go straight to `main`, one logical change each, English messages ending with `Co-Authored-By: Claude Code <noreply@anthropic.com>`.
- Before every commit: `git status --short && git log --oneline -3` (other sessions commit to this checkout). Before every push: `git pull --ff-only origin main`.
- **`demo-down` is only valid after Task 5's cutover.** While the two manifests still live in `k3s/argocd/apps/`, `root`'s `selfHeal` recreates the Application within seconds of a delete.
- Never run `./inspect.sh` or the inspector's full suite — it posts to the real Telegram. Run individual check scripts and single test files only.
- Do not recreate containers without approval. `docker compose restart <service>` re-reads a bind-mounted config without recreating anything.
- Rollout is gated: do not run Task 5 until the owner confirms the `lab-environment` repo's compose eval loop is verified.
- A `Released` PV never rebinds. The lab's PVs must be deleted on every teardown (the node directory survives, so Postgres/Consul data is kept and `db-init` reseeds idempotently).

## Review Focus

1. **A half-finished `demo-down`** (namespace gone, lab PVs left `Released`) — the next `demo-up` must still come up instead of leaving Postgres/Consul `Pending`. Pinned by Task 2's lifecycle test (a `Released` lab PV is deleted before the manifests are applied).
2. **`demo-down` invoked without `--yes`** — nothing may be deleted. Pinned by Task 2's lifecycle test (no `delete` call reaches kubectl).
3. **The Grafana gate never evaluates** because `kube_namespace_created` is filtered out of the KSM scrape — the `Lab API Down` rule would be silently dead even during a demo. Pinned by Task 3's live query returning `1` while the lab is up.
4. **An absent namespace turns the capacity check into a page** ("API not reachable") instead of silence. Pinned by Task 4's empty-lists test case.
5. **A lab PV left `Released` pages the inspector all night** while the lab is intentionally off, and a failed teardown goes unnoticed. Pinned by Task 4's released-PV test (the two lab names excluded, other Released PVs still flagged).

---

### Task 1: Correct the spec before building on it

Six facts found while planning change the spec. Fix it first so the plan and spec agree.

**Files:**
- Modify: `docs/superpowers/specs/2026-12-06-lab-environment-demo-on-demand-design.md`
- Commit: the file is currently untracked.

- [ ] **Step 1: Apply the corrections**

1. §Design 2 `demo-up` step 1: apply **both** `demo/argocd-app.yaml` and `demo/lab-lanes-appset.yaml`. Page 18 (PR lane) needs the ApplicationSet; the spec's single-file command would make it silently unavailable.
2. §Design 2 `demo-down` step 3: the PVs are not conditional. Deleting the namespace leaves both PVs `Released`, and a `Released` PV never rebinds, so the next `demo-up` would leave Postgres/Consul `Pending`. State that `lab-environment-postgres` and `lab-environment-consul-data` **must** be deleted after the namespace (the node directory is retained).
3. §Design 3 inspector path: `vps_oracle/host-native/inspector/k3s-capacity-pressure.sh` does not exist; the check is `k3s/inspector-checks/checks/k3s-capacity-pressure.sh`. Add that it already lists an absent namespace as empty lists and reports nothing; only a test pins that.
4. §Design 3 monitoring: gating the probe needs `kube_namespace_created` added to the KSM `keep` allow-list in `vps_oracle/compose/monitoring/prometheus/prometheus.yml`, or the expression can never match.
5. §Design 5 CI: the workflow's `k3s/argocd/apps/lab-lanes-appset.yaml` path trigger becomes stale; the existing `k3s/apps/lab-environment/**` glob already covers the new location, so the line is dropped, not rewritten.
6. §Risks, first bullet: deleting the namespace does **not** delete the Postgres data. The claim is removed and Postgres stops, but the `Retain` PV's node directory survives; `db-init` reseeds either way.

- [ ] **Step 2: Commit**

```bash
git status --short && git log --oneline -3
git add docs/superpowers/specs/2026-12-06-lab-environment-demo-on-demand-design.md
git commit -m "docs: correct the demo-on-demand spec from planning findings

The lanes ApplicationSet must be applied on demo-up, the lab PVs must be
deleted on every teardown or they never rebind, the inspector check lives
under k3s/inspector-checks/, and the probe gate needs the KSM metric in
the scrape keep-list."
```

---

### Task 2: Move the demo manifests, add the lifecycle scripts, pin them with hermetic tests

**Files:**
- Create: `k3s/apps/lab-environment/demo/argocd-app.yaml`
- Create: `k3s/apps/lab-environment/demo/lab-lanes-appset.yaml`
- Create: `k3s/apps/lab-environment/demo/demo-up` (executable)
- Create: `k3s/apps/lab-environment/demo/demo-down` (executable)
- Create: `k3s/apps/lab-environment/tests/test-demo-lifecycle.sh`
- Modify: `k3s/apps/lab-environment/tests/test-lanes.py:13` (the `APPSET` path)
- Modify: `k3s/apps/lab-environment/README.md:209` (the appset path in prose)
- Modify: `.github/workflows/repo-conventions.yml` (drop the stale glob on both triggers; add the new test step)
- Modify: `k3s/apps/lab-environment/demo/lib.sh:1-2` (header comment now covers three helpers)

**Interfaces:**
- Consumes: nothing.
- Produces for Tasks 5–6:
  - `k3s/apps/lab-environment/demo/demo-up` — no arguments; env `LAB_ENV_REPO` (default `$HOME/jerome/lab-environment`), `DEMO_LIFECYCLE_TIMEOUT` (default `600`; `0` = one attempt, no waiting), `LAB_NODE_IP` (default `10.0.0.95`, from `lib.sh`).
  - `k3s/apps/lab-environment/demo/demo-down --yes` — any other invocation exits `2` and deletes nothing.
  - Both source `demo/lib.sh` for `die`, `NS`, `BUSINESS`, `NODE`, `CONSUL`.

- [ ] **Step 1: Write the failing lifecycle test**

Create `k3s/apps/lab-environment/tests/test-demo-lifecycle.sh` following `test-demo-baseline.sh`'s shape: `HERE=$(cd "$(dirname "$0")" && pwd)`, `DEMO=$HERE/../demo`, a `$WORK/bin` stub directory prepended to `PATH`, `export DEMO_LIFECYCLE_TIMEOUT=0 LAB_NODE_IP=10.0.0.95`, `LAB_ENV_REPO=$WORK/lab-repo` with an executable `scripts/init-consul-kv.sh` stub that appends `$CONSUL_HTTP_ADDR` to `$WORK/seed`, and a `$WORK/calls` file where `kubectl` appends its argv, one line per call. Stub `kubectl` answers:

| Invocation | Stub answer |
|---|---|
| `get pv <name> -o jsonpath=*` | `$FAKE_PHASE` (default `Bound`); fails once the name is in `$WORK/state` |
| `get ns lab-environment` | success until `$WORK/state` records the namespace delete |
| `-n argocd get application lab-environment -o jsonpath=*` | `Synced/Healthy` |
| `-n lab-environment rollout status deployment/*` | success |
| `delete namespace *` / `delete pv *` | success, and record the target in `$WORK/state` |
| `apply *` | success |

The state file only exists so `demo-down`'s final verification (namespace and PVs gone) can pass in the stub harness.

Stub `curl` answers `200`/`<vets/>` for any path containing `/api/vet/vets`, and `$FAKE_KV_BODY` (default `<value>postgres</value>`; empty = `404`) for `/v1/kv/`.

Assertions, as `PASS`/`FAIL` lines plus a non-zero exit on failure (copy the three-line `assert_true <name> <true|false>` helper from `vps_oracle/host-native/inspector/tests/lib.sh`; reset `$WORK/calls` and `$WORK/out` before each case so `has`/`grep` see only that case's run):

```bash
check "demo-down refuses without --yes" 2 "$DEMO/demo-down"
assert_true "no delete reached kubectl" "$(grep -q ' delete ' "$WORK/calls" && echo false || echo true)"

check "demo-down --yes tears down in order" 0 "$DEMO/demo-down" --yes
# the recorded delete lines are, in order:
#   delete -f */demo/lab-lanes-appset.yaml
#   delete -f */demo/argocd-app.yaml
#   delete namespace lab-environment
#   delete pv lab-environment-postgres lab-environment-consul-data
has "$WORK/out" "lab down"

FAKE_PHASE=Released check "demo-up removes a Released lab PV first" 0 "$DEMO/demo-up"
# the line `delete pv lab-environment-postgres` precedes the first `apply -f` line in $WORK/calls
FAKE_PHASE=Bound check "demo-up never deletes a Bound PV" 0 "$DEMO/demo-up"
assert_true "no PV delete recorded for a Bound lab" "$(grep -q 'delete pv' "$WORK/calls" && echo false || echo true)"

: > "$WORK/seed"
check "demo-up seeds Consul KV from the lab repo" 0 "$DEMO/demo-up"
assert_true "seed ran with CONSUL_HTTP_ADDR=http://10.0.0.95:30092" \
  "$(grep -qx 'http://10.0.0.95:30092' "$WORK/seed" && echo true || echo false)"

FAKE_KV_BODY= LAB_ENV_REPO=$WORK/empty check "demo-up fails with a pointer when KV is empty and no seed script" 1 "$DEMO/demo-up"
has "$WORK/out" "seed Consul KV"
```

- [ ] **Step 2: Run it to verify it fails**

Run: `bash k3s/apps/lab-environment/tests/test-demo-lifecycle.sh`
Expected: FAIL — `demo-up`/`demo-down` do not exist.

- [ ] **Step 3: Create the two manifests at their new paths**

Copy `k3s/argocd/apps/lab-environment.yaml` → `k3s/apps/lab-environment/demo/argocd-app.yaml` and `k3s/argocd/apps/lab-lanes-appset.yaml` → `k3s/apps/lab-environment/demo/lab-lanes-appset.yaml`, unchanged except for a header comment on each:

```yaml
# Demo-on-demand: applied by demo/demo-up, NOT by the app-of-apps in
# k3s/argocd/apps/. Re-adding this file there restores always-on behaviour
# (the documented rollback).
```

- [ ] **Step 4: Write `demo-up`**

Source `lib.sh`, then, in order:

1. For each of `lab-environment-postgres`, `lab-environment-consul-data`: if `kubectl get pv "$pv" -o jsonpath='{.status.phase}'` prints `Released`, `kubectl delete pv "$pv"`. (Never touch a `Bound` PV — that is a running lab's storage.)
2. `kubectl apply -f "$DEMO_DIR/argocd-app.yaml" -f "$DEMO_DIR/lab-lanes-appset.yaml"`.
3. Wait until the namespace exists and `kubectl -n argocd get application lab-environment -o jsonpath='{.status.sync.status}/{.status.health.status}'` reads `Synced/Healthy`, with `deadline=$((SECONDS + ${DEMO_LIFECYCLE_TIMEOUT:-600}))`.
4. Wait for `kubectl -n "$NS" rollout status deployment/<d>` for `consul $BUSINESS`.
5. If `$LAB_ENV_REPO/scripts/init-consul-kv.sh` exists, run `CONSUL_HTTP_ADDR="$CONSUL" bash "$LAB_ENV_REPO/scripts/init-consul-kv.sh"` (idempotent `kv put`s; it also resets the chaos toggles). Otherwise GET `$CONSUL/v1/kv/config/customers-service/data/db.host`; on 404 `die "Consul KV is not seeded — run the step in k3s/apps/lab-environment/README.md, section 'After bringing it up: seed Consul KV (once)'"`.
6. Wait for `curl -fsS --max-time 3 "http://$NODE:30097/api/vet/vets"` to return 200.
7. Print `lab up`.

- [ ] **Step 5: Write `demo-down`**

Require exactly `--yes` (`[ "${1:-}" = "--yes" ] && [ $# -eq 1 ]` or `die "usage: demo-down --yes"`; `die` exits 2). Then, in order, each with `--ignore-not-found`:

1. `kubectl delete -f "$DEMO_DIR/lab-lanes-appset.yaml"`
2. `kubectl delete -f "$DEMO_DIR/argocd-app.yaml"`
3. `kubectl delete namespace "$NS" --timeout=300s`
4. `kubectl delete pv lab-environment-postgres lab-environment-consul-data --timeout=120s`

Then verify and print: namespace gone, no `lab-*` Application/ApplicationSet in `argocd`, no lab PVs → `lab down`. The header comment states that the PV objects are deleted but `/var/lib/lab-environment/*` is retained, and that `demo-down` must not be used while the manifests are still in `k3s/argocd/apps/`.

- [ ] **Step 6: Update the references that point at the old paths**

- `test-lanes.py:13` → `os.path.join(REPO, "k3s/apps/lab-environment/demo/lab-lanes-appset.yaml")`.
- `k3s/apps/lab-environment/README.md:209` → `k3s/apps/lab-environment/demo/lab-lanes-appset.yaml`.
- `.github/workflows/repo-conventions.yml`: delete `- 'k3s/argocd/apps/lab-lanes-appset.yaml'` from both `on.push.paths` and `on.pull_request.paths` (`k3s/apps/lab-environment/**` covers the new location); add a step after the demo-baseline step:
  ```yaml
      - name: Run demo lifecycle tests
        run: bash k3s/apps/lab-environment/tests/test-demo-lifecycle.sh
  ```
- `demo/lib.sh` header: "Shared by demo-baseline, demo-up and demo-down."

- [ ] **Step 7: Run the tests**

```bash
bash k3s/apps/lab-environment/tests/test-demo-lifecycle.sh   # ALL PASS
bash k3s/apps/lab-environment/tests/test-lanes.sh            # ALL PASS
bash k3s/apps/lab-environment/tests/test-demo-baseline.sh    # ALL PASS
python3 .github/scripts/check-compose-conventions.py         # no failure
```

- [ ] **Step 8: Commit**

```bash
git status --short && git log --oneline -3
git add k3s/apps/lab-environment/demo k3s/apps/lab-environment/tests \
        k3s/apps/lab-environment/README.md .github/workflows/repo-conventions.yml
git commit -m "lab: add demo-up/demo-down and move the lab manifests out of the app-of-apps

The files are inert until the two originals leave k3s/argocd/apps/."
```

---

### Task 3: Gate the always-on "Lab API Down" alert on the namespace existing

**Files:**
- Modify: `vps_oracle/compose/monitoring/grafana/provisioning/alerting/probe-rules.yml:257-292` (the `probe_lab_api` rule)
- Modify: `vps_oracle/compose/monitoring/prometheus/prometheus.yml:144-160` (the `kube_state_metrics` keep list)

**Interfaces:**
- Consumes: nothing.
- Produces: an alert that evaluates only while `lab-environment` exists, so the default down state is `NoData` → `noDataState: OK`.

- [ ] **Step 1: Gate the rule's expression**

In `probe-rules.yml`, replace the rule's `expr` (only the first `refId: A` model) with:

```yaml
              expr: 'probe_success{instance="http://100.100.140.33:30097/api/vet/vets"} and on() kube_namespace_created{namespace="lab-environment"}'
```

and extend the comment above the rule: the gate is what keeps a deliberately off lab silent; `and on()` keeps the probe's value while the namespace exists.

- [ ] **Step 2: Keep the gate's metric in the KSM scrape**

In `prometheus.yml`, add `namespace_created` to the `keep` regex (it becomes `kube_namespace_created`) and update the comment above it — the list is no longer only the dashboard/`k3s-rules.yml` set; it also carries the lab API probe's namespace gate.

- [ ] **Step 3: Reload Prometheus and verify the gate**

```bash
cd vps_oracle/compose/monitoring && docker compose restart prometheus
# creation timestamp of the namespace (lab is currently up): non-empty
curl -s http://172.19.0.4:9090/api/v1/query \
  --data-urlencode 'query=kube_namespace_created{namespace="lab-environment"}'
# the gated expression itself: value "1"
curl -s http://172.19.0.4:9090/api/v1/query \
  --data-urlencode 'query=probe_success{instance="http://100.100.140.33:30097/api/vet/vets"} and on() kube_namespace_created{namespace="lab-environment"}'
```

- [ ] **Step 4: Verify Grafana picked up the provisioned change**

```bash
cd vps_oracle/compose/monitoring
set -a; . ./.env; set +a
GRAFANA_IP=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}' grafana | awk '{print $1}')
curl -s -u "$GRAFANA_USER_NAME:$GRAFANA_ADMIN_PASSWORD" \
  "http://$GRAFANA_IP:3000/api/v1/provisioning/alert-rules" \
  | jq -r '.[] | select(.uid=="probe_lab_api") | .data[0].model.expr'
```

Expected: the gated expression. If it still shows the old one after a minute, `docker compose restart grafana` (restart, not `up -d`).

- [ ] **Step 5: Commit**

```bash
git status --short && git log --oneline -3
git add vps_oracle/compose/monitoring
git commit -m "monitoring: gate the lab API probe on the namespace existing

The lab becomes demo-on-demand; probe_success keeps reporting 0 while it is
off, so the alert is ANDed with kube_namespace_created. That metric was
filtered out of the KSM scrape, so it joins the keep list."
```

---

### Task 4: Stop the inspector paging on an intentionally absent lab

**Files:**
- Modify: `k3s/inspector-checks/checks/k3s-released-pvs.sh` (exclude the two lab PV names)
- Modify: `k3s/inspector-checks/tests/test-k3s-alerts.sh` (fixture + assertions)
- Modify: `k3s/inspector-checks/tests/test-k3s-capacity-pressure.sh` (empty-lists case)
- Modify: `k3s/inspector-checks/checks/k3s-capacity-pressure.sh` (comment only)
- Modify: `vps_oracle/host-native/inspector/README.md:55,59`

**Interfaces:**
- Consumes: the PV names from Task 2's documented lifecycle.
- Produces: silence from both checks while the lab is down; any other Released PV still flags.

- [ ] **Step 1: Invoke the `inspector-check` skill** and follow it — it enforces the one-to-one check/test pairing and the location rule.

- [ ] **Step 2: Write the failing assertions first**

`test-k3s-alerts.sh`: add both lab PVs to `pv.json` as `Released`, then assert:

```bash
assert_true "a lab PV left Released is not flagged (intentional while the lab is off)" \
  "$(grep -q 'lab-environment-postgres' <<<"$out" && echo false || echo true)"
assert_true "an unrelated Released PV is still flagged" \
  "$(grep -q '"target":"PV pvc-stale"' <<<"$out" && echo true || echo false)"
```

`test-k3s-capacity-pressure.sh`: add a case whose kubectl stub returns `{"items":[]}` for `resourcequota`, `replicasets` and `pods` (an absent namespace lists empty, not an error), and assert empty output:

```bash
assert_true "silent when the lab namespace is absent (all lists empty)" \
  "$([ -z "$out" ] && echo true || echo false)"
```

- [ ] **Step 3: Run both tests to verify the released-PV one fails**

```bash
bash k3s/inspector-checks/tests/test-k3s-alerts.sh            # FAIL: lab PV flagged
bash k3s/inspector-checks/tests/test-k3s-capacity-pressure.sh # PASS already (pins the behaviour)
```

- [ ] **Step 4: Exclude the lab PVs**

In `k3s-released-pvs.sh`'s jq filter, keep the `Released` selection but drop the two names:

```jq
select(.status.phase == "Released"
       and .metadata.name != "lab-environment-postgres"
       and .metadata.name != "lab-environment-consul-data")
```

Comment why: the lab is off by default, its PVs are `Released` by design between demos, and a teardown that forgets them is recovered by `demo-up`, so paging would be noise rather than a signal. Add the same one-line rationale to the capacity check's header (an absent namespace lists empty, so it reports nothing).

- [ ] **Step 5: Run both tests again**

Run: `bash k3s/inspector-checks/tests/test-k3s-alerts.sh && bash k3s/inspector-checks/tests/test-k3s-capacity-pressure.sh`
Expected: both `ALL PASS` (or the harness's success line). Do **not** run `./inspect.sh`.

- [ ] **Step 6: Update the two README bullets**

- `k3s-released-pvs.sh`: add "the two `lab-environment-*` static PVs are excluded — the lab is off by default and its PVs are `Released` between demos on purpose."
- `k3s-capacity-pressure.sh`: add "when the lab is down every fetch is an empty list and the check reports nothing (pinned by its test)."

- [ ] **Step 7: Commit**

```bash
git status --short && git log --oneline -3
git add k3s/inspector-checks vps_oracle/host-native/inspector/README.md
git commit -m "inspector: stop flagging the lab while it is off by design

The lab's two static PVs are Released between demos; exclude them by name.
Pin the capacity check's silence on an absent namespace with a test."
```

---

### Task 5: Cut over — remove the lab from the always-on app-of-apps, update the current-state docs

**Files:**
- Delete: `k3s/argocd/apps/lab-environment.yaml`
- Delete: `k3s/argocd/apps/lab-lanes-appset.yaml`
- Modify: `k3s/apps/lab-environment/README.md` (heading, monitoring paragraph, lifecycle section)
- Modify: `k3s/README.md:45,48,141-151,228`
- Modify: `README.md:69`
- Modify: `docs/demo/00-preflight.md` (bring-up step)
- Modify: `docs/demo/README.md` (one intro sentence)
- Modify: `vps_oracle/host-native/npm-nodeport-relay/README.md` (note under the port table)

**Interfaces:**
- Consumes: Tasks 2–4 (scripts, gated alert, inspector behaviour).
- Produces: the default cluster state — no lab Application, ApplicationSet, namespace or PVs.

- [ ] **Step 1: Delete the two manifests from the managed directory**

```bash
git rm k3s/argocd/apps/lab-environment.yaml k3s/argocd/apps/lab-lanes-appset.yaml
```

- [ ] **Step 2: Update the lab's README**

- Change `## Runs always-on, on vps-oracle2` to `## Runs on demand, on vps-oracle2` and state: on the vps-oracle2 agent since 2026-09-24; demo-on-demand since 2026-12-07 — its Application and the `lab-lanes` ApplicationSet are outside the always-on app-of-apps and are applied by `demo/demo-up`.
- In the monitoring sentence, say `Lab API Down` is gated on the namespace existing (`kube_namespace_created`), so nothing pages while the lab is off; `vps-oracle2 k3s Kubelet Down` is always on.
- Add a `## Demo lifecycle` section (place it before "Service discovery and config") with:
  - `demo/demo-up` — applies the two manifests, waits for sync + the five Deployments, seeds Consul KV (or points at the seed step), checks `/api/vet/vets`. Run from the repo root on vps_oracle.
  - `demo/demo-down --yes` — deletes the ApplicationSet and Application, the namespace, then `lab-environment-postgres` and `lab-environment-consul-data`. Explain that the PV objects must go (a `Released` PV never rebinds) while `/var/lib/lab-environment/*` is retained, so Postgres/Consul data survives and `db-init` reseeds.
  - Rollback: re-add the two files to `k3s/argocd/apps/`; `root` recreates the Applications.
  - The `*.lab.jerome.cloudns.asia` NPM hosts return 502 while the lab is off — expected, nothing alerts.
  - Never run `demo-down` while the manifests are still in `k3s/argocd/apps/`.

- [ ] **Step 3: Update the rest of the current-state docs**

- `k3s/README.md:141-151` children list: change the `lab-environment` bullet to say it is **not** in the always-on set by default; `apps/lab-environment/demo/demo-up` applies it, and `lab-lanes` moves with it (`apps/lab-environment/demo/lab-lanes-appset.yaml`).
- `k3s/README.md:48`: append "(the lab API probe is gated on the namespace existing, so it is silent while the lab is off)".
- `k3s/README.md:45`: qualify the lab as "(when the demo is up)".
- `k3s/README.md:228`: "always-on on the vps-oracle2 agent node since 2026-09-24" → "on the vps-oracle2 agent node since 2026-09-24; demo-on-demand since 2026-12-07".
- `README.md:69`: `lab-environment` becomes "demo-on-demand since 2026-12-07, scheduled onto the vps-oracle2 agent node".
- `docs/demo/00-preflight.md`: make "Bring the lab up" the first command (`k3s/apps/lab-environment/demo/demo-up`), after the `git pull`; Expected result mentions that the always-on probe is gated so the off state is quiet.
- `docs/demo/README.md`: one sentence in the intro — the lab is off by default; preflight brings it up.
- `npm-nodeport-relay/README.md`: after the port table, note that the four `*.lab` rows are demo-only and return 502 until `demo-up`; no alert is attached.

- [ ] **Step 4: Run every local check that the workflow runs for these paths**

```bash
python3 .github/scripts/check-compose-conventions.py
bash k3s/apps/lab-environment/tests/test-demo-lifecycle.sh
bash k3s/apps/lab-environment/tests/test-lanes.sh
bash k3s/apps/lab-environment/tests/test-demo-baseline.sh
bash k3s/inspector-checks/tests/test-k3s-alerts.sh
bash k3s/inspector-checks/tests/test-k3s-capacity-pressure.sh
```

- [ ] **Step 5: Commit and push (owner approval required)**

```bash
git status --short && git log --oneline -3
git add -A README.md k3s docs/demo vps_oracle/host-native/npm-nodeport-relay/README.md
git commit -m "lab: make the lab demo-on-demand

Remove the lab Application and the lab-lanes ApplicationSet from the
app-of-apps; demo/demo-up applies them. Document the lifecycle, update the
always-on claims, and note the demo-only NPM hosts."
git pull --ff-only origin main && git push
```

- [ ] **Step 6: Let `root` prune the two Application objects**

```bash
kubectl -n argocd annotate application root argocd.argoproj.io/refresh=hard --overwrite
# wait until root is on the pushed revision and the children are gone
kubectl -n argocd get application root -o jsonpath='{.status.sync.revision}'
kubectl -n argocd get applications | grep -E 'lab-environment|lab-lanes' || echo "lab apps gone"
kubectl -n argocd get applicationset lab-lanes 2>&1 | grep -q NotFound
```

Expected: `git rev-parse HEAD` equals the revision; no lab Application/ApplicationSet. The namespace is still running (the Application had no `resources-finalizer`).

- [ ] **Step 7: Tear the now-orphaned lab down**

```bash
k3s/apps/lab-environment/demo/demo-down --yes
```

Expected: `lab down`; the namespace, both PVs and all lab pods are gone.

- [ ] **Step 8: Confirm the alert is quiet in the down state**

```bash
curl -s http://172.19.0.4:9090/api/v1/query \
  --data-urlencode 'query=kube_namespace_created{namespace="lab-environment"}'
```

Expected: empty result (after at most one 60 s scrape). The Grafana rule is then `NoData` → `OK`.

---

### Task 6: Acceptance — one full down→up→down cycle

**Files:** none (verification only; fix docs in place if a step contradicts them).

**Interfaces:**
- Consumes: everything above.

- [ ] **Step 1: Bring the lab up**

Run: `k3s/apps/lab-environment/demo/demo-up`
Expected: `lab up`. The log shows both manifests applied, the five Deployments rolled out, the Consul seed, and a 200 from `/api/vet/vets`.

- [ ] **Step 2: Verify the baseline and the rest of the cluster**

```bash
k3s/apps/lab-environment/demo/demo-baseline          # baseline OK
kubectl -n lab-environment get pods | grep -v -E 'Running|Completed'   # header only
kubectl -n argocd get application lab-environment -o jsonpath='{.status.sync.status}/{.status.health.status}'  # Synced/Healthy
curl -s http://172.19.0.4:9090/api/v1/query \
  --data-urlencode 'query=kube_namespace_created{namespace="lab-environment"}'  # value = creation ts
```

Also check `argocd app list` — every other application `Synced`/`Healthy`, and `kubectl get pods -A | grep -v -E 'Running|Completed'` shows nothing unexpected.

- [ ] **Step 3: Tear it down again (the shipped default state)**

Run: `k3s/apps/lab-environment/demo/demo-down --yes`
Expected: `lab down`; `kubectl get ns lab-environment` is `NotFound`; `kubectl get pv | grep lab-environment` is empty.

- [ ] **Step 4: Verify nothing pages while the lab is off**

```bash
bash k3s/inspector-checks/checks/k3s-released-pvs.sh        # no output
bash k3s/inspector-checks/checks/k3s-capacity-pressure.sh   # no output
curl -s http://172.19.0.4:9090/api/v1/query \
  --data-urlencode 'query=probe_success{instance="http://100.100.140.33:30097/api/vet/vets"} and on() kube_namespace_created{namespace="lab-environment"}'  # empty
```

Do **not** run `./inspect.sh`.

- [ ] **Step 5: Report**

State the result of each acceptance criterion from the spec against the observed output, including any deviation. If a doc line was wrong during the cycle, fix it and commit as a separate `docs:` change.

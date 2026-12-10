#!/usr/bin/env bash
# Behaviour tests for demo-up / demo-down against stubbed kubectl and curl.
# No cluster access: every external call goes to a stub in $WORK/bin.
# The stubs are stateful across calls only so demo-down's final verification
# (namespace and PVs gone) can pass.
set -uo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
DEMO=$HERE/../demo
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

mkdir -p "$WORK/bin" "$WORK/lab-repo/scripts" "$WORK/empty"
export CALLS=$WORK/calls STATE=$WORK/state SEED_LOG=$WORK/seed
export DEMO_LIFECYCLE_TIMEOUT=0
export LAB_NODE_IP=10.0.0.95
export LAB_ENV_REPO=$WORK/lab-repo
export PATH=$WORK/bin:$PATH

: > "$CALLS"
: > "$STATE"
: > "$SEED_LOG"

cat > "$WORK/lab-repo/scripts/init-consul-kv.sh" <<'EOF'
#!/bin/bash
echo "${CONSUL_HTTP_ADDR}" >> "$SEED_LOG"
echo "seed" >> "$CALLS"
EOF
chmod +x "$WORK/lab-repo/scripts/init-consul-kv.sh"

cat > "$WORK/bin/kubectl" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$CALLS"
state() { grep -qx "$1" "$STATE"; }

# Single PV phase read (demo-up).
if [ "$1" = "get" ] && [ "$2" = "pv" ] && [ "${3:-}" != "-o" ]; then
  state "pv:$3" && exit 1
  printf '%s' "${FAKE_PHASE:-Bound}"; exit 0
fi
# Namespace existence / verification.
if [ "$1" = "get" ] && [ "$2" = "ns" ]; then
  case " $* " in
    *"jsonpath={.status.phase}"*) printf '%s' "${FAKE_NS_PHASE:-Active}"; exit 0 ;;
  esac
  if state "ns:$3"; then
    case " $* " in *" --ignore-not-found "*) exit 0 ;; *) exit 1 ;; esac
  fi
  printf 'namespace/%s\n' "$3"; exit 0
fi
# Application status (demo-up readiness).
if [ "$1" = "-n" ] && [ "$2" = "argocd" ] && [ "$3" = "get" ] && [ "$4" = "application" ]; then
  printf '%s' "Synced/Healthy"; exit 0
fi
# Application/ApplicationSet listing (demo-down verification): nothing left.
if [ "$1" = "-n" ] && [ "$2" = "argocd" ] && [ "$3" = "get" ]; then
  exit 0
fi
# Hook Jobs still carry ArgoCD's hook-finalizer after the Application is gone.
if [ "$1" = "-n" ] && [ "$2" = "lab-environment" ] && [ "$3" = "get" ] && [ "$4" = "job.batch/db-init" ]; then
  printf '%s' '{"metadata":{"finalizers":["argocd.argoproj.io/hook-finalizer","batch.kubernetes.io/job-tracking"]}}'
  exit 0
fi
if [ "$1" = "-n" ] && [ "$2" = "lab-environment" ] && [ "$3" = "get" ] && [ "$4" = "jobs" ]; then
  state "ns:lab-environment" || printf 'job.batch/db-init\n'
  exit 0
fi
if [ "$1" = "-n" ] && [ "$2" = "lab-environment" ] && [ "$3" = "patch" ]; then
  [ -z "${FAKE_PATCH_FAIL:-}" ] || exit 1
  exit 0
fi
# Deletes record their targets so later reads behave like the real cluster.
if [ "$1" = "delete" ] && [ "$2" = "namespace" ]; then
  echo "ns:$3" >> "$STATE"; exit 0
fi
if [ "$1" = "delete" ] && [ "$2" = "pv" ]; then
  shift 2
  for n in "$@"; do case "$n" in --*) ;; *) echo "pv:$n" >> "$STATE" ;; esac; done
  exit 0
fi
exit 0
EOF
chmod +x "$WORK/bin/kubectl"

cat > "$WORK/bin/curl" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$CALLS"
case "$*" in
  *"/api/vet/vets"*) printf '<vets/>'; exit 0 ;;
  *"/v1/kv/"*)
    body="${FAKE_KV_BODY-<value>postgres</value>}"
    [ -n "$body" ] || exit 22
    printf '%s' "$body"; exit 0 ;;
esac
exit 0
EOF
chmod +x "$WORK/bin/curl"

# The relay units live on vps_oracle; the runner has no systemd. Keep the
# test hermetic: track "unit:<port>" in $STATE so is-active reflects the
# lifecycle demo-up/demo-down drive.
cat > "$WORK/bin/systemctl" <<'EOF'
#!/usr/bin/env bash
printf 'systemctl %s\n' "$*" >> "$CALLS"
case "$1" in
  is-active)
    shift; [ "${1:-}" = "--quiet" ] && shift
    grep -qx "unit:${1}" "$STATE" && exit 0 || exit 3 ;;
  start)
    shift; echo "unit:${1}" >> "$STATE"; exit 0 ;;
  stop)
    shift
    grep -vx "unit:${1}" "$STATE" > "$STATE.tmp" || true
    mv "$STATE.tmp" "$STATE"; exit 0 ;;
esac
exit 0
EOF
chmod +x "$WORK/bin/systemctl"

cat > "$WORK/bin/sudo" <<'EOF'
#!/usr/bin/env bash
[ "${1:-}" = "-n" ] && shift
exec "$@"
EOF
chmod +x "$WORK/bin/sudo"

relays_started() { # every lab relay active
  local p
  for p in 30092 30094 30095 30097; do
    grep -qx "unit:nodeport-relay@$p.service" "$STATE" || return 1
  done
}
relays_stopped() {
  ! grep -q '^unit:nodeport-relay@3009[2457]\.service$' "$STATE"
}

fails=0
assert_true() {
  local desc="$1" cond="$2"
  if [ "$cond" = "true" ]; then echo "PASS $desc"; else echo "FAIL $desc"; fails=$((fails+1)); fi
}
check() { # check <name> <expected-exit> <cmd...>
  local name=$1 want=$2 got=0; shift 2
  "$@" > "$WORK/out" 2>&1 || got=$?
  if [ "$got" = "$want" ]; then echo "PASS $name"; else
    echo "FAIL $name (exit $got, want $want)"; sed 's/^/    /' "$WORK/out"; fails=$((fails+1)); fi
}
has() { grep -qF -- "$2" "$1" || { echo "FAIL expected '$2' in $1"; fails=$((fails+1)); }; }
run_case() {
  : > "$CALLS"; : > "$STATE"; : > "$WORK/out"
  unset FAKE_PHASE FAKE_KV_BODY
}
order_ok() { # order_ok <file> <pattern>... : each pattern's first match is later than the last
  local f=$1 p n last=0; shift
  for p in "$@"; do
    n=$(grep -n -- "$p" "$f" | head -1 | cut -d: -f1)
    [ -n "$n" ] && [ "$n" -gt "$last" ] || return 1
    last=$n
  done
  return 0
}

echo "== demo-down requires --yes =="
run_case
check "demo-down refuses without --yes" 2 "$DEMO/demo-down"
assert_true "no delete reached kubectl" \
  "$(grep -q ' delete ' "$CALLS" && echo false || echo true)"

echo "== demo-down tears down in order =="
run_case
for p in 30092 30094 30095 30097; do echo "unit:nodeport-relay@$p.service" >> "$STATE"; done
check "demo-down --yes succeeds" 0 "$DEMO/demo-down" --yes
has "$WORK/out" "lab down"
assert_true "demo-down stops the lab's four relays" \
  "$(relays_stopped && echo true || echo false)"
assert_true "appset, app, hook finalizer, namespace, PVs in that order" \
  "$(order_ok "$CALLS" \
      'delete -f .*lab-lanes-appset.yaml' \
      'delete -f .*argocd-app.yaml' \
      'patch job.batch/db-init' \
      'delete namespace lab-environment' \
      'delete pv lab-environment-postgres' && echo true || echo false)"
assert_true "the patch does not blanket-clear finalizers" \
  "$(grep -q '"finalizers":null' "$CALLS" && echo false || echo true)"
assert_true "a non-ArgoCD finalizer is kept" \
  "$(grep -q 'batch.kubernetes.io/job-tracking' "$CALLS" && echo true || echo false)"

echo "== demo-down tolerates a Job that vanished before the patch =="
run_case
export FAKE_PATCH_FAIL=1
check "demo-down --yes still tears down" 0 "$DEMO/demo-down" --yes
has "$WORK/out" "lab down"
unset FAKE_PATCH_FAIL

echo "== demo-up refuses a Terminating namespace =="
run_case
export FAKE_NS_PHASE=Terminating
check "demo-up exits 1 with a pointed message" 1 "$DEMO/demo-up"
has "$WORK/out" "Terminating"
unset FAKE_NS_PHASE

echo "== demo-up recovers a Released PV, never touches a Bound one =="
run_case
export FAKE_PHASE=Released
check "demo-up succeeds with Released lab PVs" 0 "$DEMO/demo-up"
has "$WORK/out" "lab up"
assert_true "the Released PV is deleted before the apply" \
  "$(order_ok "$CALLS" 'delete pv lab-environment-postgres' 'apply -f ' && echo true || echo false)"

run_case
export FAKE_PHASE=Bound
check "demo-up succeeds with Bound lab PVs" 0 "$DEMO/demo-up"
assert_true "no PV delete recorded for a Bound lab" \
  "$(grep -q 'delete pv' "$CALLS" && echo false || echo true)"
assert_true "demo-up starts the lab's four relays" \
  "$(relays_started && echo true || echo false)"

echo "== demo-up leaves an already-running relay alone =="
run_case
for p in 30092 30094 30095 30097; do echo "unit:nodeport-relay@$p.service" >> "$STATE"; done
check "demo-up succeeds with the relays already active" 0 "$DEMO/demo-up"
assert_true "no relay was restarted" \
  "$(grep -q '^systemctl start ' "$CALLS" && echo false || echo true)"

echo "== demo-up seeds Consul KV from the lab repo =="
run_case
: > "$SEED_LOG"
check "demo-up runs the seed script" 0 "$DEMO/demo-up"
assert_true "seed ran with CONSUL_HTTP_ADDR=http://10.0.0.95:30092" \
  "$(grep -qx 'http://10.0.0.95:30092' "$SEED_LOG" && echo true || echo false)"

echo "== demo-up runs a present but non-executable seed script =="
run_case
chmod -x "$WORK/lab-repo/scripts/init-consul-kv.sh"
: > "$SEED_LOG"
check "demo-up still seeds" 0 "$DEMO/demo-up"
assert_true "seed ran without the execute bit" \
  "$(grep -qx 'http://10.0.0.95:30092' "$SEED_LOG" && echo true || echo false)"
chmod +x "$WORK/lab-repo/scripts/init-consul-kv.sh"
# A fresh Consul datastore has no config/<service>/data/db.*, and the business
# services crash-loop until they are seeded — so consul, then the seed, then
# the business rollouts.
assert_true "consul, then the seed, then the business rollouts" \
  "$(order_ok "$CALLS" \
      'rollout status deployment/consul' \
      '^seed$' \
      'rollout status deployment/customers-service' && echo true || echo false)"

echo "== demo-up fails with a pointer when the KV is empty and no seed script =="
run_case
export LAB_ENV_REPO=$WORK/empty
export FAKE_KV_BODY=
check "demo-up exits 1" 1 "$DEMO/demo-up"
has "$WORK/out" "seed Consul KV"

[ "$fails" -eq 0 ] && echo "ALL PASS" || { echo "$fails FAILED"; exit 1; }

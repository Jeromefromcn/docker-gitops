#!/usr/bin/env bash
# checks/nodeport-relay-loop.sh
#
# Detects the 2026-12-07 nodeport-relay fork loop: when a relay's NodePort
# Service is absent, Cilium's socket-LB has nothing to rewrite the relay's
# own connect(127.0.0.1:<port>) to. The unit's range filter now refuses that
# loopback leg before forking, but a widened range, a new relay, or a missed
# edge can reintroduce it. One socat per relay is normal (plus a transient
# child per connection); a loop reaches hundreds or thousands.
#
# Process count is the signal, not slice CPU: count is the sharp, stateless
# one (the loop forked ~1,000 processes and 26k TIME-WAIT entries), while a
# CPU rate would need a cross-run sample in the state dir. ALERT ONLY — a
# human decides whether to stop the unit or bring its backend back.
set -uo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/../lib/local.sh"

NAME="nodeport-relay-loop.sh"
MAX="${INSPECTOR_RELAY_SOCAT_MAX:-100}"

if ! command -v pgrep >/dev/null 2>&1; then
  emit_result "alert" "flagged" "check:$NAME" \
    "pgrep not available — process table not inspected"
  exit 0
fi

lines="$(pgrep -a socat 2>/dev/null)"
rc=$?
# pgrep exits 1 when nothing matches; >1 is a read failure.
if [ "$rc" -gt 1 ]; then
  emit_result "alert" "flagged" "check:$NAME" \
    "cannot read the process table (pgrep exit $rc) — relay loop not inspected"
  exit 0
fi
[ "$rc" -eq 1 ] && exit 0

declare -A per_port=()
total=0
while IFS= read -r line; do
  [ -n "$line" ] || continue
  total=$((total + 1))
  if [[ "$line" =~ TCP6?-LISTEN:([0-9]+) ]]; then
    p="${BASH_REMATCH[1]}"
    per_port[$p]=$(( ${per_port[$p]:-0} + 1 ))
  fi
done <<<"$lines"

reported=0
for p in "${!per_port[@]}"; do
  n="${per_port[$p]}"
  if [ "$n" -ge "$MAX" ]; then
    emit_result "alert" "flagged" "nodeport-relay@$p" \
      "$n socat processes on NodePort $p (threshold $MAX) — fork loop; stop the unit and check why its back end is missing (2026-12-07)"
    reported=$((reported + 1))
  fi
done

# A loop spread across many relays, or one whose cmdline no longer names a
# port, still shows a total far above one-per-relay.
if [ "$reported" -eq 0 ] && [ "$total" -ge "$MAX" ]; then
  emit_result "alert" "flagged" "nodeport-relay" \
    "$total socat processes total (threshold $MAX) — possible fork loop; inspect 'pgrep -a socat'"
fi

#!/usr/bin/env bash
# tests/test-nodeport-relay-loop.sh — hermetic pgrep stub.
set -uo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/../../../vps_oracle/host-native/inspector/tests/lib.sh"

work_dir="$(mktemp -d)"
bin_dir="$work_dir/bin"
mkdir -p "$bin_dir"

write_pgrep() { # write_pgrep <body>
  cat > "$bin_dir/pgrep" <<EOF
#!/usr/bin/env bash
$1
EOF
  chmod +x "$bin_dir/pgrep"
}

check="$SCRIPT_DIR/../checks/nodeport-relay-loop.sh"

echo "== healthy fleet (one parent per relay) does not alert =="
write_pgrep '
for p in 30090 30098 30110 30111 30112 30113 30114 30115 30116 30117; do
  echo "100 socat TCP6-LISTEN:$p,fork,reuseaddr,range=[::ffff:172.19.0.0]/112 TCP:127.0.0.1:$p"
done
exit 0'
out="$(PATH="$bin_dir:$PATH" "$check")"
assert_true "no alert for a healthy relay fleet" "$([ -z "$out" ] && echo true || echo false)"

echo "== one port over threshold alerts and names it =="
write_pgrep '
for i in $(seq 1 150); do
  echo "$i socat TCP6-LISTEN:30097,fork,reuseaddr,range=[::ffff:172.19.0.0]/112 TCP:127.0.0.1:30097"
done
for p in 30090 30098; do echo "1 socat TCP6-LISTEN:$p,fork,reuseaddr TCP:127.0.0.1:$p"; done
exit 0'
out="$(PATH="$bin_dir:$PATH" "$check")"
assert_true "alert names nodeport-relay@30097" "$(grep -q 'nodeport-relay@30097' <<<"$out" && echo true || echo false)"
assert_true "alert carries the count and threshold" "$(grep -q '150 socat processes' <<<"$out" && grep -q 'threshold 100' <<<"$out" && echo true || echo false)"
assert_true "healthy ports are not reported" "$(grep -q 'nodeport-relay@30090' <<<"$out" && echo false || echo true)"

echo "== boundary: 99 does not alert, 100 does =="
write_pgrep '
for i in $(seq 1 99); do echo "$i socat TCP-LISTEN:30094,fork,reuseaddr TCP:127.0.0.1:30094"; done
exit 0'
out="$(PATH="$bin_dir:$PATH" "$check")"
assert_true "99 is below the default threshold" "$([ -z "$out" ] && echo true || echo false)"
write_pgrep '
for i in $(seq 1 100); do echo "$i socat TCP-LISTEN:30094,fork,reuseaddr TCP:127.0.0.1:30094"; done
exit 0'
out="$(PATH="$bin_dir:$PATH" "$check")"
assert_true "100 reaches the default threshold" "$(grep -q 'nodeport-relay@30094' <<<"$out" && echo true || echo false)"

echo "== threshold is configurable =="
write_pgrep '
for i in $(seq 1 20); do echo "$i socat TCP-LISTEN:30094,fork,reuseaddr TCP:127.0.0.1:30094"; done
exit 0'
out="$(INSPECTOR_RELAY_SOCAT_MAX=20 PATH="$bin_dir:$PATH" "$check")"
assert_true "INSPECTOR_RELAY_SOCAT_MAX=20 alerts at 20" "$(grep -q 'nodeport-relay@30094' <<<"$out" && echo true || echo false)"

echo "== unreadable process table alerts instead of skipping =="
write_pgrep 'exit 2'
out="$(PATH="$bin_dir:$PATH" "$check")"
assert_true "pgrep failure raises an alert" "$(grep -q '"tier":"alert"' <<<"$out" && grep -qi 'process table' <<<"$out" && echo true || echo false)"

echo "== no matches is not an error =="
write_pgrep 'exit 1'
out="$(PATH="$bin_dir:$PATH" "$check")"
assert_true "pgrep exit 1 (no socat) is silent" "$([ -z "$out" ] && echo true || echo false)"

echo "== alert tier never pretends to delete =="
write_pgrep '
for i in $(seq 1 150); do echo "$i socat TCP-LISTEN:30097,fork,reuseaddr TCP:127.0.0.1:30097"; done
exit 0'
out="$(PATH="$bin_dir:$PATH" "$check")"
assert_true "no deleted/would-delete action" "$(grep -Eq '"action":"(deleted|would-delete)"' <<<"$out" && echo false || echo true)"
assert_true "tier is alert" "$(grep -q '"tier":"alert"' <<<"$out" && echo true || echo false)"

rm -rf "$work_dir"
finish_tests

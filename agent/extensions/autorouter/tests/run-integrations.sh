#!/usr/bin/env bash
# Run every loopback integration, one at a time, with a per-test timeout.
#
# Each one spawns pi against a fake provider and takes 60-90 s, which is longer
# than a foreground shell usually allows — so this runs them in sequence and
# prints one line per test plus a summary. Run it detached when the shell has a
# short timeout:
#
#   nohup ./tests/run-integrations.sh > /tmp/integrations.log 2>&1 &
#
# Exit status is 0 only when every test passed.
set -u

cd "$(dirname "$0")/.." || exit 1
TIMEOUT="${INTEGRATION_TIMEOUT:-300}"

TESTS=(
  review-scope
  effort-failover
  ask-boss
  classifier-outage
  cooldown-recovery
  reviewer-chain
  partial-handoff
  noop-escalation
  classifier-context
  model-switch
  compaction-retry
  retry-takeover
  failover-continuation
  answer-verdict
)

passed=0
failed=()
skipped=()

for name in "${TESTS[@]}"; do
  file="tests/$name.integration.py"
  if [ ! -f "$file" ]; then
    echo "SKIP  $name (no $file)"
    skipped+=("$name")
    continue
  fi
  echo "=== $name ==="
  if timeout "$TIMEOUT" python "$file"; then
    echo "PASS  $name"
    passed=$((passed + 1))
  else
    echo "FAIL  $name (exit $?)"
    failed+=("$name")
  fi
done

echo
echo "--- summary ---"
echo "passed:  $passed"
if [ ${#failed[@]} -gt 0 ]; then
  echo "failed:  ${failed[*]}"
fi
if [ ${#skipped[@]} -gt 0 ]; then
  echo "skipped: ${skipped[*]}"
fi
[ ${#failed[@]} -eq 0 ]

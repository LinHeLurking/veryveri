#!/usr/bin/env bash
# End-to-end check of the verification driver using a scripted backend.
#
# It exercises the parts that do not depend on a real solver: deriving one task
# per observation point, handing the task to a backend process, turning the
# result into evidence, and gating it.  A backend that says "proved" for the
# first claim and "violated" for the second must produce exactly that report and
# a nonzero exit code.
set -euo pipefail

root=$(cd -- "$(dirname -- "$0")/../.." && pwd)
driver=${1:?driver path}
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

cat > "$work/module.mlir" <<'MLIR'
func.func @withdraw(%balance: !vv.int, %amount: !vv.int) -> !vv.int attributes {vv.domain = "0 <= amount <= balance", vv.target = "bounded_proved"} {
  %zero = vv.int.const 0
  %nonneg = vv.cmp %amount, %zero {predicate = "sge"} : !vv.int, !vv.int
  vv.require %nonneg
  %before = vv.snapshot %balance : !vv.int
  %old = vv.old %before : !vv.snapshot<!vv.int>
  %after = vv.sub %old, %amount : !vv.int
  %holds = vv.cmp %after, %zero {predicate = "sge"} : !vv.int, !vv.int
  vv.ensure %holds result %after : !vv.int
  %impossible = vv.cmp %amount, %zero {predicate = "sgt"} : !vv.int, !vv.int
  vv.ensure %impossible
  return %after : !vv.int
}
MLIR

# The backend records the tasks it saw and answers per claim: the first claim is
# proved, the second is "violated" — the driver must not merge them.
cat > "$work/backend.sh" <<'BACKEND'
#!/usr/bin/env bash
set -euo pipefail
task=$1
module=$2
result=$3
claim=$(sed -n 's/.*"claim_id": *"\([^"]*\)".*/\1/p' "$task")
cp "$task" "$(dirname "$result")/seen-$(basename "$task")"
if [[ $claim == *"#ensure1" ]]; then
  cat > "$result" <<JSON
{"schema": "veryveri.result", "version": 1, "claim_id": "$claim",
 "kind": "proved", "level": "proved",
 "checker": {"name": "scripted", "version": "1"},
 "scope": "0 <= amount <= balance", "completion": "complete",
 "proof": {"theorem": "withdraw_ensure1", "axioms": ["propext"], "premises": ["domain"], "uncovered": []},
 "obligations": [], "coverage_gaps": [], "trusted_scopes": [], "errors": []}
JSON
else
  cat > "$result" <<JSON
{"schema": "veryveri.result", "version": 1, "claim_id": "$claim",
 "kind": "violated", "level": "none",
 "checker": {"name": "scripted", "version": "1"},
 "scope": "0 <= amount <= balance", "completion": "complete",
 "exploration": {"explored_states": 5, "explored_depth": 2, "stop_reason": "", "trace": ["withdraw(0, 1) -> 0", "return -1"]},
 "obligations": [], "coverage_gaps": [], "trusted_scopes": [], "errors": []}
JSON
fi
BACKEND
chmod +x "$work/backend.sh"

set +e
"$driver" "$work/module.mlir" --out "$work/report" --backend "$work/backend.sh"
status=$?
set -e

if [[ $status -ne 1 ]]; then
  echo "expected exit 1 for a report with a violated claim, got $status" >&2
  exit 1
fi

report="$work/report/report.json"
[[ -s "$report" ]] || { echo "driver wrote no report" >&2; exit 1; }

python3 - "$report" "$work" <<'CHECK'
import json, pathlib, sys

report = json.loads(pathlib.Path(sys.argv[1]).read_text())
work = pathlib.Path(sys.argv[2])
claims = report["claims"]
assert len(claims) == 2, claims

first, second = claims
assert first["claim_id"] == "withdraw#ensure1", first
assert first["policy_result"] == "satisfied", first
assert first["own_level"] == first["effective_level"] == "proved", first
assert first["target_level"] == "bounded_proved", first
assert second["claim_id"] == "withdraw#ensure2", second
assert second["policy_result"] == "violated", second
assert "return -1" in second["counterexample"], second

tasks = sorted(work.glob("report/seen-task-*.json"))
assert len(tasks) == 2, tasks
task = json.loads(tasks[0].read_text())
assert task["schema"] == "veryveri.task"
assert task["kind"] == "logic"
assert task["exit"] == "return"
assert task["domain"] == "0 <= amount <= balance", task["domain"]
assert task["limits"]["timeout_ms"] > 0
logic = task["logic"]
assert logic["function"] == "withdraw", logic
assert any("require@" in condition for condition in logic["entry_conditions"]), logic

summary = report["summary"]
assert summary == {"claims": 2, "failed": 1, "passed": 1}, summary
print("driver checks passed")
CHECK

#!/usr/bin/env bash
# End-to-end check of model claims with a scripted backend.
#
# A model contributes one claim per invariant and per temporal goal; the task
# names the model and the operations the developer declared, so the backend and
# the report can state which operations the atomicity premise covers.
set -euo pipefail

root=$(cd -- "$(dirname -- "$0")/../.." && pwd)
driver=${1:?driver path}
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

cat > "$work/module.mlir" <<'MLIR'
vv.model @ledger : !vv.record<debit: !vv.int, credit: !vv.int> {
  vv.init {
    %one = vv.int.const 1
    %zero = vv.int.const 0
    %state = vv.construct(%one, %zero) {fields = ["debit", "credit"]} : (!vv.int, !vv.int) -> !vv.record<debit: !vv.int, credit: !vv.int>
    vv.yield %state : !vv.record<debit: !vv.int, credit: !vv.int>
  }
  vv.operation @transfer = @transfer
  vv.operation @read_balance = @read_balance
  vv.invariant "BalancesConserved" {
  ^bb0(%s: !vv.record<debit: !vv.int, credit: !vv.int>):
    %debit = vv.field %s {field = "debit"} : !vv.record<debit: !vv.int, credit: !vv.int> -> !vv.int
    %credit = vv.field %s {field = "credit"} : !vv.record<debit: !vv.int, credit: !vv.int> -> !vv.int
    %sum = vv.add %debit, %credit : !vv.int
    %one = vv.int.const 1
    %ok = vv.cmp %sum, %one {predicate = "eq"} : !vv.int, !vv.int
    vv.yield %ok : i1
  }
  vv.temporal "AcceptedCompletes" attributes {kind = "leads_to"} {
  ^bb0(%s: !vv.record<debit: !vv.int, credit: !vv.int>):
    %debit = vv.field %s {field = "debit"} : !vv.record<debit: !vv.int, credit: !vv.int> -> !vv.int
    %zero = vv.int.const 0
    %from = vv.cmp %debit, %zero {predicate = "sgt"} : !vv.int, !vv.int
    %credit = vv.field %s {field = "credit"} : !vv.record<debit: !vv.int, credit: !vv.int> -> !vv.int
    %to = vv.cmp %credit, %zero {predicate = "sgt"} : !vv.int, !vv.int
    vv.yield %from, %to : i1, i1
  }
}
func.func private @transfer(%s: !vv.record<debit: !vv.int, credit: !vv.int>) -> !vv.record<debit: !vv.int, credit: !vv.int>
func.func private @read_balance(%s: !vv.record<debit: !vv.int, credit: !vv.int>) -> !vv.int
MLIR

cat > "$work/backend.sh" <<'BACKEND'
#!/usr/bin/env bash
set -euo pipefail
task=$1
result=$3
claim=$(sed -n 's/.*"claim_id": *"\([^"]*\)".*/\1/p' "$task")
cp "$task" "$(dirname "$result")/seen-$(basename "$task")"
cat > "$result" <<JSON
{"schema": "veryveri.result", "version": 1, "claim_id": "$claim",
 "kind": "bounded_proved", "level": "bounded_proved",
 "checker": {"name": "scripted-tlc", "version": "1"},
 "scope": "reachable states through transfer and read_balance", "completion": "complete",
 "exploration": {"explored_states": 4, "explored_depth": 2, "stop_reason": "", "trace": []},
 "assumptions": ["atomicity premise: transfer and read_balance are atomic relative to each other", "scheduling: weak fairness WF_vars(step) for every declared operation step"],
 "obligations": [], "coverage_gaps": [], "trusted_scopes": [], "errors": []}
JSON
BACKEND
chmod +x "$work/backend.sh"

set +e
"$driver" "$work/module.mlir" --out "$work/report" --backend "$work/backend.sh" \
  --target bounded_proved
status=$?
set -e
[[ $status -eq 0 ]] || { echo "expected exit 0, got $status" >&2; cat "$work/report/report.json" 2>/dev/null; exit 1; }

python3 - "$work/report/report.json" "$work" <<'CHECK'
import json, pathlib, sys

report = json.loads(pathlib.Path(sys.argv[1]).read_text())
claims = report["claims"]
assert len(claims) == 2, claims
ids = sorted(claim["claim_id"] for claim in claims)
assert ids == ["ledger#invariant1-BalancesConserved",
               "ledger#temporal-AcceptedCompletes-leads_to"], ids
for claim in claims:
    assert claim["policy_result"] == "satisfied", claim
    assert claim["effective_level"] == "bounded_proved", claim
    premises = " ".join(claim["assumptions"])
    assert "atomicity premise" in premises, claim
    assert "weak fairness" in premises, claim

tasks = sorted(pathlib.Path(sys.argv[2]).glob("report/seen-task-*.json"))
assert len(tasks) == 2, tasks
for path in tasks:
    task = json.loads(path.read_text())
    assert task["kind"] == "temporal", task
    temporal = task["temporal"]
    assert temporal["model"] == "ledger", temporal
    assert temporal["operations"] == ["transfer", "read_balance"], temporal
    assert temporal["property"], temporal
    assert task["limits"]["max_states"] > 0
print("model claim checks passed")
CHECK

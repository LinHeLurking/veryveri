#!/usr/bin/env bash
# A rejection must leave the state its contract says it leaves.  Snapshotting
# the value at entry is what makes that checkable: reading the field again at
# the clause would compare the mutated value with itself.
set -euo pipefail

root=$(cd -- "$(dirname -- "$0")/../.." && pwd)
driver=${1:?driver path}
backend=${2:?lean backend path}
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

# Debits first, then refuses: the balance has already moved.
cat > "$work/bad.mlir" <<'MLIR'
func.func @close_bad(%acct: !vv.record<balance: !vv.int, active: i1>) -> !vv.record<balance: !vv.int, active: i1> {
  %bal = vv.field %acct {field = "balance"} : !vv.record<balance: !vv.int, active: i1> -> !vv.int
  %before = vv.snapshot %bal : !vv.int
  %active = vv.field %acct {field = "active"} : !vv.record<balance: !vv.int, active: i1> -> i1
  vv.require %active {on_reject} loc("acct.cpp":6:3)
  %one = vv.int.const 1
  %debited = vv.sub %bal, %one : !vv.int
  %moved = vv.construct(%debited, %active) {fields = ["balance", "active"]} : (!vv.int, i1) -> !vv.record<balance: !vv.int, active: i1>
  vv.guard %active {kind = "entry", failure = "reject"} loc("acct.cpp":9:3)
  %now = vv.field %moved {field = "balance"} : !vv.record<balance: !vv.int, active: i1> -> !vv.int
  %old = vv.old %before : !vv.snapshot<!vv.int>
  %same = vv.cmp %now, %old {predicate = "eq"} : !vv.int, !vv.int
  vv.ensure %same {on = "reject"} loc("acct.cpp":7:3)
  return %moved : !vv.record<balance: !vv.int, active: i1>
}
MLIR

# Refuses before touching the balance: nothing moved, the clause holds.
cat > "$work/good.mlir" <<'MLIR'
func.func @close_good(%acct: !vv.record<balance: !vv.int, active: i1>) -> !vv.record<balance: !vv.int, active: i1> {
  %bal = vv.field %acct {field = "balance"} : !vv.record<balance: !vv.int, active: i1> -> !vv.int
  %before = vv.snapshot %bal : !vv.int
  %active = vv.field %acct {field = "active"} : !vv.record<balance: !vv.int, active: i1> -> i1
  vv.require %active {on_reject} loc("acct.cpp":16:3)
  vv.guard %active {kind = "entry", failure = "reject"} loc("acct.cpp":19:3)
  %old = vv.old %before : !vv.snapshot<!vv.int>
  %same = vv.cmp %bal, %old {predicate = "eq"} : !vv.int, !vv.int
  vv.ensure %same {on = "reject"} loc("acct.cpp":17:3)
  %one = vv.int.const 1
  %debited = vv.sub %bal, %one : !vv.int
  %moved = vv.construct(%debited, %active) {fields = ["balance", "active"]} : (!vv.int, i1) -> !vv.record<balance: !vv.int, active: i1>
  return %moved : !vv.record<balance: !vv.int, active: i1>
}
MLIR

set +e
"$driver" "$work/bad.mlir" --out "$work/bad-report" --logic-backend "$backend" --target proved > /dev/null 2>&1
bad_status=$?
set -e
[[ $bad_status -eq 1 ]] || { echo "expected the debited rejection to fail, got $bad_status" >&2; exit 1; }

python3 - "$work/bad-report/report.json" <<'CHECK'
import json, pathlib, sys

claim = json.loads(pathlib.Path(sys.argv[1]).read_text())["claims"][0]
assert claim["policy_result"] == "violated", claim
# The witness is the state at rejection: the balance has already been debited.
assert "balance = 0" in claim["counterexample"], claim
assert "active = false" in claim["counterexample"], claim
assert claim["counterexample"].endswith("acct.cpp:7:3"), claim
CHECK

"$driver" "$work/good.mlir" --out "$work/good-report" --logic-backend "$backend" --target proved > /dev/null 2>&1 || {
  echo "expected the refusal before the debit to hold" >&2; exit 1; }
python3 - "$work/good-report/report.json" <<'CHECK'
import json, pathlib, sys

claim = json.loads(pathlib.Path(sys.argv[1]).read_text())["claims"][0]
assert claim["policy_result"] == "satisfied", claim
assert claim["effective_level"] == "proved", claim
CHECK

echo "reject-state checks passed"

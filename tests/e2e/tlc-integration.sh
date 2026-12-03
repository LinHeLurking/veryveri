#!/usr/bin/env bash
# The whole temporal path in one run: the driver derives a claim from
# `vv.invariant`, hands the task to the real TLC backend, and the report states
# the level together with the premises the model depends on.
#
# This is the integration the design asks for: a bounded result is only
# meaningful when the atomicity of the declared operations and the fixed weak
# fairness travel with it.
set -euo pipefail

root=$(cd -- "$(dirname -- "$0")/../.." && pwd)
driver=${1:?driver path}
backend=${2:?tlc backend path}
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
}
func.func @transfer(%s: !vv.record<debit: !vv.int, credit: !vv.int>) -> !vv.record<debit: !vv.int, credit: !vv.int> {
  %debit = vv.field %s {field = "debit"} : !vv.record<debit: !vv.int, credit: !vv.int> -> !vv.int
  %credit = vv.field %s {field = "credit"} : !vv.record<debit: !vv.int, credit: !vv.int> -> !vv.int
  %one = vv.int.const 1
  %nextDebit = vv.sub %debit, %one : !vv.int
  %nextCredit = vv.add %credit, %one : !vv.int
  %next = vv.construct(%nextDebit, %nextCredit) {fields = ["debit", "credit"]} : (!vv.int, !vv.int) -> !vv.record<debit: !vv.int, credit: !vv.int>
  return %next : !vv.record<debit: !vv.int, credit: !vv.int>
}
func.func @read_balance(%s: !vv.record<debit: !vv.int, credit: !vv.int>) -> !vv.int {
  %debit = vv.field %s {field = "debit"} : !vv.record<debit: !vv.int, credit: !vv.int> -> !vv.int
  return %debit : !vv.int
}
MLIR

"$driver" "$work/module.mlir" --out "$work/report" --backend "$backend" >/dev/null

python3 - "$work/report/report.json" <<'CHECK'
import json, pathlib, sys

report = json.loads(pathlib.Path(sys.argv[1]).read_text())
claims = report["claims"]
assert len(claims) == 1, claims
claim = claims[0]
assert claim["claim_id"] == "ledger#invariant1-BalancesConserved", claim
assert claim["policy_result"] == "satisfied", claim
assert claim["effective_level"] == "bounded_proved", claim
assert "TLC" in claim["completion"], claim["completion"]

assumptions = " ".join(claim["assumptions"])
assert "atomic relative to each other" in assumptions, assumptions
assert "weak fairness" in assumptions, assumptions
assert "finite domain" in assumptions or "[-8, 8]" in assumptions, assumptions
print("temporal integration passed")
CHECK

#!/usr/bin/env bash
# The bootstrap row's second half: a claim whose target is `proved` but whose
# own evidence is only `runtime_checked` must report the shortfall, and a claim
# whose necessary dependency is a declaration must let the reader follow the
# risk path back to that declaration.
set -euo pipefail

root=$(cd -- "$(dirname -- "$0")/../.." && pwd)
driver=${1:?driver path}
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

# A guarded function: entry and exit checks that refuse bad values, plus a
# division whose divisor is a parameter — so the claim carries a definedness
# premise next to the guard evidence.
cat > "$work/guarded.mlir" <<'MLIR'
func.func @ratio(%value: !vv.int, %divisor: !vv.int) -> !vv.int attributes {vv.target = "proved", vv.domain = "0 <= value <= 100"} {
  %zero = vv.int.const 0
  %nonneg = vv.cmp %value, %zero {predicate = "sge"} : !vv.int, !vv.int
  vv.require %nonneg {vv.reason = "value >= 0"} loc("ratio.py":6:5)
  vv.guard %nonneg {kind = "entry", failure = "raise"} loc("ratio.py":6:5)
  %nonzero = vv.cmp %divisor, %zero {predicate = "ne"} : !vv.int, !vv.int
  vv.require %nonzero {vv.kind = "domain", vv.reason = "divisor is nonzero"} loc("ratio.py":8:14)
  %result = vv.div %value, %divisor : !vv.int loc("ratio.py":8:14)
  %ok = vv.cmp %result, %zero {predicate = "sge"} : !vv.int, !vv.int
  vv.ensure %ok result %result : !vv.int loc("ratio.py":9:5)
  vv.guard %ok {kind = "exit", failure = "raise"} loc("ratio.py":9:5)
  return %result : !vv.int loc("ratio.py":10:5)
}
MLIR

run() {
  local budget=$1 out=$2
  "$driver" "$work/guarded.mlir" --out "$work/$out" --max-downgrade "$budget" \
    > /dev/null 2>&1 || true
}

# The design's row is "target proved, actual runtime_checked, budget 1": a
# guarded result is two ranks below a proof, so a budget of one still reports
# the shortfall rather than accepting it.
run 1 no-budget
python3 - "$work/no-budget/report.json" <<'CHECK'
import json, pathlib, sys

claim = json.loads(pathlib.Path(sys.argv[1]).read_text())["claims"][0]
assert claim["own_level"] == "runtime_checked", claim
assert claim["target_level"] == "proved", claim
assert claim["policy_result"] == "violated", claim
assert any("requires a stronger level" in reason
           for reason in claim["assumptions"]), claim
CHECK

# Budget 2 reaches the target: the same shortfall is accepted, and the report
# still states both the level actually reached and the premise the guard
# evidence rests on.
run 2 with-budget
python3 - "$work/with-budget/report.json" <<'CHECK'
import json, pathlib, sys

claim = json.loads(pathlib.Path(sys.argv[1]).read_text())["claims"][0]
assert claim["policy_result"] == "accepted_with_downgrade", claim
assert claim["own_level"] == "runtime_checked", claim
assert claim["effective_level"] == "runtime_checked", claim
assumptions = " ".join(claim["assumptions"])
assert "divisor is nonzero" in assumptions, claim
assert "not discharged by an interface guard" in assumptions, claim
CHECK

# A claim that stands on a declaration: the risk path must name the declaration
# itself, and the policy decides whether it may be relied on.
cat > "$work/declared.mlir" <<'MLIR'
func.func @normalized(%value: !vv.int) -> !vv.int attributes {vv.target = "unsafe_proved"} {
  vv.trust_scope attributes {contract = "ensure result >= 0", reason = "native normalisation", audit_status = "pending"} {
    %zero = vv.int.const 0
    %ok = vv.cmp %value, %zero {predicate = "sge"} : !vv.int, !vv.int
    vv.ensure %ok result %value : !vv.int loc("native.py":12:5)
    vv.yield
  } loc("native_bridge.py":84:5)
  return %value : !vv.int
}

func.func @caller(%value: !vv.int) -> !vv.int attributes {vv.target = "proved", vv.dependencies = ["normalized"]} {
  %r = vv.call @normalized(%value) : (!vv.int) -> !vv.int
  %zero = vv.int.const 0
  %ok = vv.cmp %r, %zero {predicate = "sge"} : !vv.int, !vv.int
  vv.ensure %ok result %r : !vv.int loc("caller.py":20:5)
  return %r : !vv.int
}
MLIR

"$driver" "$work/declared.mlir" --out "$work/declared-allow" --trust allow > /dev/null 2>&1 || true
python3 - "$work/declared-allow/report.json" <<'CHECK'
import json, pathlib, sys

claims = {claim["claim_id"]: claim for claim in
          json.loads(pathlib.Path(sys.argv[1]).read_text())["claims"]}
risky = claims["normalized#ensure1"]
# The declaration itself carries no strength, only a risk path to its source.
assert risky["policy_result"] == "unsafe", risky
assert risky["own_level"] is None and risky["effective_level"] is None, risky
assert risky["risk_paths"] and "native_bridge.py:84" in risky["risk_paths"][0], risky
CHECK

set +e
"$driver" "$work/declared.mlir" --out "$work/declared-deny" --trust deny > /dev/null 2>&1
denied=$?
set -e
[[ $denied -eq 1 ]] || { echo "expected the denied declaration to fail the run" >&2; exit 1; }
python3 - "$work/declared-deny/report.json" <<'CHECK'
import json, pathlib, sys

claim = json.loads(pathlib.Path(sys.argv[1]).read_text())["claims"][0]
assert claim["policy_result"] == "violated", claim
assert any("denied by policy" in reason or "policy denies" in reason
           for reason in claim["assumptions"]), claim
CHECK

echo "downgrade and trust checks passed"

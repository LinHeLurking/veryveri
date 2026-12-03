#!/usr/bin/env bash
# A callee's contract is stated in its own parameters; at a call site it is the
# actual arguments that must satisfy it, and the caller's own clauses have to
# establish the substituted condition.
set -euo pipefail

root=$(cd -- "$(dirname -- "$0")/../.." && pwd)
driver=${1:?driver path}
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

cat > "$work/module.mlir" <<'MLIR'
func.func @priced(%amount: !vv.int) -> !vv.int {
  %zero = vv.int.const 0
  %ok = vv.cmp %amount, %zero {predicate = "sge"} : !vv.int, !vv.int
  vv.require %ok {vv.reason = "amount >= 0"} loc("p.py":3:5)
  return %amount : !vv.int
}

func.func @good(%amount: !vv.int) attributes {vv.domain = "amount >= 0"} {
  %zero = vv.int.const 0
  %ok = vv.cmp %amount, %zero {predicate = "sge"} : !vv.int, !vv.int
  vv.require %ok {vv.reason = "amount >= 0"} loc("p.py":8:5)
  %r = vv.call @priced(%amount) : (!vv.int) -> !vv.int loc("p.py":9:11)
  %nonneg = vv.cmp %r, %zero {predicate = "sge"} : !vv.int, !vv.int
  vv.ensure %nonneg result %r : !vv.int loc("p.py":10:5)
  return
}

func.func @bad(%amount: !vv.int) {
  %r = vv.call @priced(%amount) : (!vv.int) -> !vv.int loc("p.py":14:11)
  %zero = vv.int.const 0
  %nonneg = vv.cmp %r, %zero {predicate = "sge"} : !vv.int, !vv.int
  vv.ensure %nonneg result %r : !vv.int loc("p.py":15:5)
  return
}
MLIR

"$driver" "$work/module.mlir" --out "$work/report" --backend /bin/true > /dev/null 2>&1 || true

python3 - "$work/report/report.json" <<'CHECK'
import json, pathlib, sys

claims = {claim["claim_id"]: claim for claim in
          json.loads(pathlib.Path(sys.argv[1]).read_text())["claims"]}

good = claims["good#ensure1"]["call_sites"]
assert len(good) == 1, good
assert good[0]["callee"] == "priced", good
assert good[0]["premises"] == ["amount >= 0"], good
assert good[0]["established"] is True, good
assert good[0]["line"] == 9, good

bad = claims["bad#ensure1"]["call_sites"]
assert len(bad) == 1, bad
assert bad[0]["established"] is False, bad
assert "does not establish" in bad[0]["reason"], bad
assert "amount >= 0" in bad[0]["reason"], bad
CHECK

# A guarantee of an earlier call is a fact a later call may stand on: the
# checker does not have to inline both to make the chain composable.
cat > "$work/chain.mlir" <<'MLIR'
func.func @check(%amount: !vv.int) -> !vv.int {
  %zero = vv.int.const 0
  %ok = vv.cmp %amount, %zero {predicate = "sge"} : !vv.int, !vv.int
  vv.require %ok {vv.reason = "amount >= 0"} loc("p.py":3:5)
  vv.ensure %ok result %amount : !vv.int {vv.predicate = "result >= 0"} loc("p.py":4:5)
  return %amount : !vv.int
}

func.func @charge(%amount: !vv.int) -> !vv.int {
  %zero = vv.int.const 0
  %ok = vv.cmp %amount, %zero {predicate = "sge"} : !vv.int, !vv.int
  vv.require %ok {vv.reason = "amount >= 0"} loc("charge.py":3:5)
  return %amount : !vv.int
}

func.func @chain(%amount: !vv.int) {
  %checked = vv.call @check(%amount) : (!vv.int) -> !vv.int loc("p.py":20:13)
  %charged = vv.call @charge(%checked) : (!vv.int) -> !vv.int loc("p.py":21:13)
  %zero = vv.int.const 0
  %ok = vv.cmp %charged, %zero {predicate = "sge"} : !vv.int, !vv.int
  vv.ensure %ok result %charged : !vv.int loc("p.py":22:5)
  return
}
MLIR

"$driver" "$work/chain.mlir" --out "$work/chain-report" --backend /bin/true > /dev/null 2>&1 || true

python3 - "$work/chain-report/report.json" <<'CHECK'
import json, pathlib, sys

claims = {claim["claim_id"]: claim for claim in
          json.loads(pathlib.Path(sys.argv[1]).read_text())["claims"]}
sites = claims["chain#ensure1"]["call_sites"]
byCallee = {site["callee"]: site for site in sites}
assert len(sites) == 2, sites
assert byCallee["charge"]["established"] is True, byCallee["charge"]
# The guarantee that makes it established is the earlier call's postcondition.
assert byCallee["check"]["guarantees"] == ["result >= 0"], byCallee["check"]
# The caller itself has no entry clause, so the first call's premise is not
# established — the chain does not invent one.
assert byCallee["check"]["established"] is False, byCallee["check"]
CHECK

# A branch condition that decides the edge to the call is a fact, and its
# negation is a different fact: the then-edge establishes `amount >= 0`, the
# else-edge establishes only `not (amount >= 0)`.
cat > "$work/branched.mlir" <<'MLIR'
func.func @priced(%amount: !vv.int) -> !vv.int {
  %zero = vv.int.const 0
  %ok = vv.cmp %amount, %zero {predicate = "sge"} : !vv.int, !vv.int
  vv.require %ok {vv.reason = "amount >= 0"} loc("p.py":3:5)
  return %amount : !vv.int
}

func.func @then_edge(%amount: !vv.int) {
  %zero = vv.int.const 0
  %nonneg = vv.cmp %amount, %zero {predicate = "sge"} : !vv.int, !vv.int
  cf.cond_br %nonneg, ^charged, ^skipped
^charged:
  %r = vv.call @priced(%amount) : (!vv.int) -> !vv.int loc("p.py":12:13)
  vv.ensure %nonneg result %r : !vv.int loc("p.py":13:5)
  return
^skipped:
  return
}

func.func @else_edge(%amount: !vv.int) {
  %zero = vv.int.const 0
  %nonneg = vv.cmp %amount, %zero {predicate = "sge"} : !vv.int, !vv.int
  cf.cond_br %nonneg, ^skipped, ^charged
^charged:
  %r = vv.call @priced(%amount) : (!vv.int) -> !vv.int loc("p.py":24:13)
  vv.ensure %nonneg result %r : !vv.int loc("p.py":25:5)
  return
^skipped:
  return
}
MLIR

"$driver" "$work/branched.mlir" --out "$work/branched-report" --backend /bin/true > /dev/null 2>&1 || true

python3 - "$work/branched-report/report.json" <<'CHECK'
import json, pathlib, sys

claims = {claim["claim_id"]: claim for claim in
          json.loads(pathlib.Path(sys.argv[1]).read_text())["claims"]}
then = claims["then_edge#ensure1"]["call_sites"]
else_ = claims["else_edge#ensure1"]["call_sites"]
assert len(then) == 1 and then[0]["established"] is True, then
assert len(else_) == 1 and else_[0]["established"] is False, else_
assert "does not establish" in else_[0]["reason"], else_
CHECK

echo "call site checks passed"

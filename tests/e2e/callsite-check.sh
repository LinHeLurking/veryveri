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

echo "call site checks passed"

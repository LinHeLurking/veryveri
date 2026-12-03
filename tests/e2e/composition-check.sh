#!/usr/bin/env bash
# Composition: a caller decided from a proved summary, and a caller that must
# not inherit anything when that summary is refuted.
set -euo pipefail

root=$(cd -- "$(dirname -- "$0")/../.." && pwd)
driver=${1:?driver path}
backend=${2:?lean backend path}
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

# D promises a non-negative result for a non-negative argument; A needs exactly
# that.  With D's callee accepted first, A is decided from the summary.
cat > "$work/proved.mlir" <<'MLIR'
func.func @D(%x: !vv.int) -> !vv.int {
  %zero = vv.int.const 0
  %ok = vv.cmp %x, %zero {predicate = "sge"} : !vv.int, !vv.int
  vv.require %ok {vv.reason = "x >= 0"} loc("d.py":3:5)
  vv.ensure %ok result %x : !vv.int {vv.predicate = "result >= 0"} loc("d.py":4:5)
  return %x : !vv.int
}

func.func @A(%x: !vv.int) attributes {vv.dependencies = ["D"]} {
  %zero = vv.int.const 0
  %pre = vv.cmp %x, %zero {predicate = "sge"} : !vv.int, !vv.int
  vv.require %pre {vv.reason = "x >= 0"} loc("a.py":8:5)
  %r = vv.call @D(%x) : (!vv.int) -> !vv.int loc("a.py":9:11)
  %ok = vv.cmp %r, %zero {predicate = "sge"} : !vv.int, !vv.int
  vv.ensure %ok result %r : !vv.int loc("a.py":10:5)
  return
}
MLIR

# D is refuted (it returns a negative value).  There is no summary to stand on,
# so A is decided on its own — and its clause fails, because D really does
# return something negative.
cat > "$work/refuted.mlir" <<'MLIR'
func.func @D(%x: !vv.int) -> !vv.int {
  %zero = vv.int.const 0
  %one = vv.int.const 1
  %negated = vv.sub %zero, %one : !vv.int
  %ok = vv.cmp %negated, %zero {predicate = "sge"} : !vv.int, !vv.int
  vv.ensure %ok result %negated : !vv.int {vv.predicate = "result >= 0"} loc("d.py":4:5)
  return %negated : !vv.int
}

func.func @A(%x: !vv.int) attributes {vv.dependencies = ["D"]} {
  %r = vv.call @D(%x) : (!vv.int) -> !vv.int loc("a.py":9:11)
  %zero = vv.int.const 0
  %ok = vv.cmp %r, %zero {predicate = "sge"} : !vv.int, !vv.int
  vv.ensure %ok result %r : !vv.int loc("a.py":10:5)
  return
}
MLIR

check() {
  local module=$1 expectA=$2 expectD=$3
  local out="$work/$(basename "$module" .mlir)"
  set +e
  "$driver" "$work/$module" --out "$out" --logic-backend "$backend" --target proved > /dev/null 2>&1
  set -e
  python3 - "$out/report.json" "$expectA" "$expectD" <<'CHECK'
import json, pathlib, sys

claims = {claim["claim_id"]: claim for claim in
          json.loads(pathlib.Path(sys.argv[1]).read_text())["claims"]}
expected_a, expected_d = sys.argv[2], sys.argv[3]
assert claims["D#ensure1"]["policy_result"] == expected_d, claims["D#ensure1"]
caller = claims["A#ensure1"]
assert caller["policy_result"] == expected_a, caller
if expected_d == "satisfied":
    # The summary is what decided the caller.
    assert any("used theorem D#ensure1" in text
               for text in caller["assumptions"]), caller
else:
    # Nothing was inherited from a refuted callee.
    assert not any("used theorem" in text for text in caller["assumptions"]), caller
CHECK
  # The driver's exit status is its verdict, not this script's: a refuted
  # composition is the expected result of the second case.
  return 0
}

check proved.mlir satisfied satisfied
check refuted.mlir violated violated

echo "composition checks passed"

#!/usr/bin/env bash
# `runtime_checked` end to end: the driver confirms the guards the source
# executes, and refuses the level when a guard is missing, weaker than the
# clause, or only logs.
set -euo pipefail

root=$(cd -- "$(dirname -- "$0")/../.." && pwd)
driver=${1:?driver path}
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

# A function whose entry and exit checks refuse bad values.
cat > "$work/guarded.mlir" <<'MLIR'
func.func @quote(%cost: !vv.int, %rate: !vv.int) -> !vv.int attributes {vv.target = "runtime_checked", vv.domain = "cost >= 0 and rate >= 0"} {
  %z = vv.int.const 0
  %c = vv.cmp %cost, %z {predicate = "sge"} : !vv.int, !vv.int
  vv.require %c
  vv.guard %c {kind = "entry", failure = "raise"} loc("legacy_quote.py":8:5)
  %r = vv.cmp %rate, %z {predicate = "sge"} : !vv.int, !vv.int
  vv.require %r
  vv.guard %r {kind = "entry", failure = "raise"} loc("legacy_quote.py":8:5)
  %product = vv.mul %cost, %rate : !vv.int
  %hundred = vv.int.const 100
  %result = vv.div %product, %hundred : !vv.int
  %ok = vv.cmp %result, %z {predicate = "sge"} : !vv.int, !vv.int
  vv.ensure %ok result %result : !vv.int loc("legacy_quote.py":12:5)
  vv.guard %ok {kind = "exit", failure = "raise"} loc("legacy_quote.py":12:5)
  return %result : !vv.int loc("legacy_quote.py":13:5)
}
MLIR

# The exit check was removed: the result is not protected any more.
cat > "$work/unguarded-exit.mlir" <<'MLIR'
func.func @quote(%cost: !vv.int) -> !vv.int attributes {vv.target = "runtime_checked"} {
  %z = vv.int.const 0
  %c = vv.cmp %cost, %z {predicate = "sge"} : !vv.int, !vv.int
  vv.require %c
  vv.guard %c {kind = "entry", failure = "raise"} loc("legacy_quote.py":8:5)
  %result = vv.mul %cost, %cost : !vv.int
  %ok = vv.cmp %result, %z {predicate = "sge"} : !vv.int, !vv.int
  vv.ensure %ok result %result : !vv.int loc("legacy_quote.py":12:5)
  return %result : !vv.int loc("legacy_quote.py":13:5)
}
MLIR

# The check runs but only logs, so it refuses nothing.
cat > "$work/logging-guard.mlir" <<'MLIR'
func.func @quote(%cost: !vv.int) -> !vv.int attributes {vv.target = "runtime_checked"} {
  %z = vv.int.const 0
  %c = vv.cmp %cost, %z {predicate = "sge"} : !vv.int, !vv.int
  vv.require %c
  vv.guard %c {kind = "entry", failure = "log"} loc("legacy_quote.py":8:5)
  %result = vv.mul %cost, %cost : !vv.int
  %ok = vv.cmp %result, %z {predicate = "sge"} : !vv.int, !vv.int
  vv.ensure %ok result %result : !vv.int loc("legacy_quote.py":12:5)
  vv.guard %ok {kind = "exit", failure = "raise"} loc("legacy_quote.py":12:5)
  return %result : !vv.int loc("legacy_quote.py":13:5)
}
MLIR

expect() {
  local module=$1 expected=$2 pattern=$3
  local out="$work/$(basename "$module" .mlir)"
  set +e
  "$driver" "$work/$module" --out "$out" > /dev/null 2>&1
  local status=$?
  set -e
  if [[ $expected == pass && $status -ne 0 ]]; then
    echo "expected $module to pass, got $status" >&2
    exit 1
  fi
  if [[ $expected == fail && $status -eq 0 ]]; then
    echo "expected $module to fail, got $status" >&2
    exit 1
  fi
  python3 - "$out/report.json" "$expected" "$pattern" <<'CHECK'
import json, pathlib, sys

report = json.loads(pathlib.Path(sys.argv[1]).read_text())
claim = report["claims"][0]
expectation, pattern = sys.argv[2], sys.argv[3]
if expectation == "pass":
    assert claim["policy_result"] == "satisfied", claim
    assert claim["effective_level"] == "runtime_checked", claim
else:
    assert claim["policy_result"] != "satisfied", claim
    text = " ".join(claim["obligations"] + claim["assumptions"] + claim["coverage_gaps"])
    assert pattern in text, (pattern, text)
CHECK
}

# A division and an exit guard at the same time: the divisor's condition is a
# premise of the guard evidence, never an obligation invented for the caller.
cat > "$work/division.mlir" <<'MLIR'
func.func @ratio(%value: !vv.int, %divisor: !vv.int) -> !vv.int attributes {vv.target = "runtime_checked"} {
  %zero = vv.int.const 0
  %nonneg = vv.cmp %value, %zero {predicate = "sge"} : !vv.int, !vv.int
  vv.require %nonneg {vv.reason = "value >= 0"} loc("ratio.py":6:5)
  vv.guard %nonneg {kind = "entry", failure = "raise"} loc("ratio.py":7:5)
  %nonzero = vv.cmp %divisor, %zero {predicate = "ne"} : !vv.int, !vv.int
  vv.require %nonzero {vv.kind = "domain", vv.reason = "divisor is nonzero"} loc("ratio.py":8:14)
  %result = vv.div %value, %divisor : !vv.int loc("ratio.py":8:14)
  %ok = vv.cmp %result, %zero {predicate = "sge"} : !vv.int, !vv.int
  vv.ensure %ok result %result : !vv.int loc("ratio.py":9:5)
  vv.guard %ok {kind = "exit", failure = "raise"} loc("ratio.py":9:5)
  return %result : !vv.int loc("ratio.py":11:5)
}
MLIR

"$driver" "$work/division.mlir" --out "$work/division-report" > /dev/null 2>&1 || {
  echo "expected the guarded division to pass" >&2; exit 1; }
python3 - "$work/division-report/report.json" <<'CHECK'
import json, pathlib, sys

claim = json.loads(pathlib.Path(sys.argv[1]).read_text())["claims"][0]
assert claim["policy_result"] == "satisfied", claim
assert claim["effective_level"] == "runtime_checked", claim
# The divisor condition is a premise of the guard evidence...
assumptions = " ".join(claim["assumptions"])
assert "divisor is nonzero" in assumptions, claim
assert "not discharged by an interface guard" in assumptions, claim
# ...and it never becomes a caller obligation or a coverage gap.
assert claim["obligations"] == [], claim
assert claim["coverage_gaps"] == [], claim
CHECK

expect guarded.mlir pass ""
expect unguarded-exit.mlir fail "no exit guard"
expect logging-guard.mlir fail "logs and continues"

echo "runtime_checked checks passed"

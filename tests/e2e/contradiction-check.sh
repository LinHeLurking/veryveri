#!/usr/bin/env bash
# A contract that cannot be satisfied is a violation of the specification, not
# an empty input domain: the run must fail and name the clauses that exclude
# each other.  A consistent contract must not be reported.
set -euo pipefail

root=$(cd -- "$(dirname -- "$0")/../.." && pwd)
driver=${1:?driver path}
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

cat > "$work/contradictory.mlir" <<'MLIR'
func.func @f(%x: !vv.int) attributes {vv.target = "proved"} {
  %five = vv.int.const 5
  %three = vv.int.const 3
  %lower = vv.cmp %x, %five {predicate = "sge"} : !vv.int, !vv.int
  vv.require %lower {vv.reason = "x >= 5"} loc("ledger.py":7:5)
  %upper = vv.cmp %x, %three {predicate = "slt"} : !vv.int, !vv.int
  vv.require %upper {vv.reason = "x < 3"} loc("ledger.py":8:5)
  %zero = vv.int.const 0
  %ok = vv.cmp %zero, %x {predicate = "sle"} : !vv.int, !vv.int
  vv.ensure %ok result %x : !vv.int loc("ledger.py":10:5)
  return
}
MLIR

cat > "$work/consistent.mlir" <<'MLIR'
func.func @f(%x: !vv.int) attributes {vv.target = "proved"} {
  %zero = vv.int.const 0
  %ten = vv.int.const 10
  %lower = vv.cmp %x, %zero {predicate = "sge"} : !vv.int, !vv.int
  vv.require %lower {vv.reason = "x >= 0"} loc("ledger.py":7:5)
  %upper = vv.cmp %x, %ten {predicate = "sle"} : !vv.int, !vv.int
  vv.require %upper {vv.reason = "x <= 10"} loc("ledger.py":8:5)
  %ok = vv.cmp %zero, %x {predicate = "sle"} : !vv.int, !vv.int
  vv.ensure %ok result %x : !vv.int loc("ledger.py":10:5)
  return
}
MLIR

cat > "$work/backend.sh" <<'BACKEND'
#!/usr/bin/env bash
set -euo pipefail
claim=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["claim_id"])' "$1")
cat > "$3" <<JSON
{"schema": "veryveri.result", "version": 1, "claim_id": "$claim",
 "kind": "proved", "level": "proved",
 "checker": {"name": "scripted", "version": "1"},
 "scope": "x >= 0 and x <= 10", "completion": "complete",
 "proof": {"theorem": "t", "axioms": [], "premises": [], "uncovered": []},
 "assumptions": [], "obligations": [], "coverage_gaps": [], "errors": []}
JSON
BACKEND
chmod +x "$work/backend.sh"

set +e
"$driver" "$work/contradictory.mlir" --out "$work/bad" --backend "$work/backend.sh" > /dev/null 2>&1
bad_status=$?
set -e
[[ $bad_status -eq 1 ]] || { echo "expected the contradictory contract to fail, got $bad_status" >&2; exit 1; }

python3 - "$work/bad/report.json" <<'CHECK'
import json, pathlib, sys

claim = json.loads(pathlib.Path(sys.argv[1]).read_text())["claims"][0]
assert claim["policy_result"] == "violated", claim
text = " ".join(claim["obligations"])
assert "x >= 5" in text and "x < 3" in text, text
assert "ledger.py:7" in text or "ledger.py:8" in text, text
CHECK

set +e
"$driver" "$work/consistent.mlir" --out "$work/good" --backend "$work/backend.sh" > /dev/null 2>&1
good_status=$?
set -e
[[ $good_status -eq 0 ]] || { echo "expected the consistent contract to pass, got $good_status" >&2; exit 1; }

python3 - "$work/good/report.json" <<'CHECK'
import json, pathlib, sys

claim = json.loads(pathlib.Path(sys.argv[1]).read_text())["claims"][0]
assert claim["policy_result"] == "satisfied", claim
CHECK

echo "precondition checks passed"

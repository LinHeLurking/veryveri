#!/usr/bin/env bash
# Two claims about the same function and judgment cannot be both accepted and
# refuted: that is a defect in the run, not two verdicts to read.
set -euo pipefail

root=$(cd -- "$(dirname -- "$0")/../.." && pwd)
driver=${1:?driver path}
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

# One function, two clauses stating the same thing about the same result.
cat > "$work/module.mlir" <<'MLIR'
func.func @f(%x: !vv.int) -> !vv.int attributes {vv.domain = "x >= 0"} {
  %zero = vv.int.const 0
  %ok = vv.cmp %x, %zero {predicate = "sge"} : !vv.int, !vv.int
  vv.ensure %ok result %x : !vv.int {vv.predicate = "result >= 0"} loc("ledger.py":12:3)
  vv.ensure %ok result %x : !vv.int {vv.predicate = "result >= 0"} loc("ledger.py":14:3)
  return %x : !vv.int
}
MLIR

# A backend that answers differently for the two claims: exactly the defect.
cat > "$work/backend.sh" <<'BACKEND'
#!/usr/bin/env bash
set -euo pipefail
claim=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["claim_id"])' "$1")
case "$claim" in
  *ensure1*) kind=proved; level=proved ;;
  *) kind=violated; level=none ;;
esac
cat > "$3" <<JSON
{"schema": "veryveri.result", "version": 1, "claim_id": "$claim",
 "kind": "$kind", "level": "$level",
 "checker": {"name": "scripted", "version": "1"},
 "scope": "x >= 0", "completion": "complete",
 "assumptions": [], "obligations": [], "coverage_gaps": [], "errors": []}
JSON
BACKEND
chmod +x "$work/backend.sh"

set +e
"$driver" "$work/module.mlir" --out "$work/report" --backend "$work/backend.sh" \
  > "$work/stdout" 2> "$work/stderr"
status=$?
set -e

[[ $status -eq 2 ]] || { echo "expected the conflicting run to stop with 2, got $status" >&2; exit 1; }
grep -q "both accepted and refuted" "$work/stderr" || {
  echo "the run did not say why it stopped" >&2; cat "$work/stderr" >&2; exit 1; }
grep -q "f#ensure1" "$work/stderr" && grep -q "f#ensure2" "$work/stderr" || {
  echo "the run did not name both claims" >&2; cat "$work/stderr" >&2; exit 1; }

# The report is still written, so the conflicting pair can be inspected.
python3 - "$work/report/report.json" <<'CHECK'
import json, pathlib, sys

report = json.loads(pathlib.Path(sys.argv[1]).read_text())
assert report["summary"]["claims"] == 2, report["summary"]
theorems = report["theorems"]
assert len(theorems) == 2, theorems
assert {theorem["status"] for theorem in theorems} == {"accepted", "refuted"}, theorems
for theorem in theorems:
    assert theorem["function"] == "f", theorem
    assert theorem["judgment"] == "result >= 0", theorem
    assert theorem["domain"] == "x >= 0", theorem
CHECK

# A consistent pair of claims must not be reported as a conflict.
cat > "$work/consistent.sh" <<'BACKEND'
#!/usr/bin/env bash
set -euo pipefail
claim=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["claim_id"])' "$1")
cat > "$3" <<JSON
{"schema": "veryveri.result", "version": 1, "claim_id": "$claim",
 "kind": "proved", "level": "proved",
 "checker": {"name": "scripted", "version": "1"},
 "scope": "x >= 0", "completion": "complete",
 "assumptions": [], "obligations": [], "coverage_gaps": [], "errors": []}
JSON
BACKEND
chmod +x "$work/consistent.sh"
"$driver" "$work/module.mlir" --out "$work/ok" --backend "$work/consistent.sh" > /dev/null 2>&1 || {
  echo "a consistent pair must not be reported as a conflict" >&2; exit 1; }

echo "theorem index conflict checks passed"

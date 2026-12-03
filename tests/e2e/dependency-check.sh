#!/usr/bin/env bash
# A downgrade accumulates along the dependency chain: the caller cannot be
# stronger than the weakest result its proof actually relied on.
set -euo pipefail

root=$(cd -- "$(dirname -- "$0")/../.." && pwd)
driver=${1:?driver path}
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

cat > "$work/module.mlir" <<'MLIR'
func.func @helper(%x: !vv.int) -> !vv.int attributes {vv.target = "bounded_proved"} {
  %z = vv.int.const 0
  %ok = vv.cmp %x, %z {predicate = "sge"} : !vv.int, !vv.int
  vv.ensure %ok result %x : !vv.int loc("lib.py":5:5)
  return %x : !vv.int
}

func.func @caller(%x: !vv.int) -> !vv.int attributes {vv.target = "proved", vv.dependencies = ["helper"]} {
  %r = vv.call @helper(%x) : (!vv.int) -> !vv.int
  %z = vv.int.const 0
  %ok = vv.cmp %r, %z {predicate = "sge"} : !vv.int, !vv.int
  vv.ensure %ok result %r : !vv.int loc("lib.py":12:5)
  return %r : !vv.int
}
MLIR

# The helper is checked only in a bounded model; the caller claims a proof.
cat > "$work/backend.sh" <<'BACKEND'
#!/usr/bin/env bash
set -euo pipefail
claim=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["claim_id"])' "$1")
if [[ $claim == helper* ]]; then
  kind=bounded_proved; level=bounded_proved
else
  kind=proved; level=proved
fi
cat > "$3" <<JSON
{"schema": "veryveri.result", "version": 1, "claim_id": "$claim",
 "kind": "$kind", "level": "$level",
 "checker": {"name": "scripted", "version": "1"},
 "scope": "x >= 0", "completion": "complete",
 "assumptions": [], "obligations": [], "coverage_gaps": [], "errors": []}
JSON
BACKEND
chmod +x "$work/backend.sh"

run() {
  local budget=$1 expected=$2
  local out="$work/report-$budget"
  set +e
  "$driver" "$work/module.mlir" --out "$out" --backend "$work/backend.sh" \
    --max-downgrade "$budget" > /dev/null 2>&1
  local status=$?
  set -e
  python3 - "$out/report.json" "$expected" "$budget" <<'CHECK'
import json, pathlib, sys

report = json.loads(pathlib.Path(sys.argv[1]).read_text())
claims = {claim["claim_id"]: claim for claim in report["claims"]}
caller = claims["caller#ensure1"]
heap = claims["helper#ensure1"]
assert heap["policy_result"] == "satisfied", heap
assert caller["own_level"] == "proved", caller
# The caller's own proof is a proof, but its necessary dependency is bounded:
# the effective level is what the gate compares with the target.
assert caller["effective_level"] == "bounded_proved", caller
assert caller["policy_result"] == sys.argv[2], caller
CHECK
}

# proved and bounded_proved are one rank apart: budget 1 accepts the downgrade
# and still shows the actual level; budget 0 refuses it.
run 1 accepted_with_downgrade
run 0 violated

echo "dependency checks passed"

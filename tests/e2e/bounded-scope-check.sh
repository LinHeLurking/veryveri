#!/usr/bin/env bash
# A bounded conclusion covers the range it states: a caller inside that range
# inherits it, a caller outside does not.
set -euo pipefail

root=$(cd -- "$(dirname -- "$0")/../.." && pwd)
driver=${1:?driver path}
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

# `priced` was checked only for amounts 0..100; two callers depend on it, one
# inside that range and one outside.
cat > "$work/module.mlir" <<'MLIR'
func.func @priced(%amount: !vv.int) -> !vv.int attributes {vv.domain = "0 <= amount <= 100", vv.target = "bounded_proved"} {
  %zero = vv.int.const 0
  %ok = vv.cmp %amount, %zero {predicate = "sge"} : !vv.int, !vv.int
  vv.ensure %ok result %amount : !vv.int loc("pricing.py":6:5)
  return %amount : !vv.int
}

func.func @inside(%amount: !vv.int) -> !vv.int attributes {vv.domain = "0 <= amount <= 100", vv.target = "proved", vv.dependencies = ["priced"]} {
  %r = vv.call @priced(%amount) : (!vv.int) -> !vv.int
  %zero = vv.int.const 0
  %ok = vv.cmp %r, %zero {predicate = "sge"} : !vv.int, !vv.int
  vv.ensure %ok result %r : !vv.int loc("pricing.py":14:5)
  return %r : !vv.int
}

func.func @outside(%amount: !vv.int) -> !vv.int attributes {vv.domain = "0 <= amount <= 1000", vv.target = "proved", vv.dependencies = ["priced"]} {
  %r = vv.call @priced(%amount) : (!vv.int) -> !vv.int
  %zero = vv.int.const 0
  %ok = vv.cmp %r, %zero {predicate = "sge"} : !vv.int, !vv.int
  vv.ensure %ok result %r : !vv.int loc("pricing.py":22:5)
  return %r : !vv.int
}
MLIR

cat > "$work/backend.sh" <<'BACKEND'
#!/usr/bin/env bash
set -euo pipefail
claim=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["claim_id"])' "$1")
cat > "$3" <<JSON
{"schema": "veryveri.result", "version": 1, "claim_id": "$claim",
 "kind": "bounded_proved", "level": "bounded_proved",
 "checker": {"name": "scripted", "version": "1"},
 "scope": "amount in [0, 100]", "completion": "complete",
 "assumptions": [], "obligations": [], "coverage_gaps": [], "errors": []}
JSON
BACKEND
chmod +x "$work/backend.sh"

"$driver" "$work/module.mlir" --out "$work/report" --backend "$work/backend.sh" \
  --max-downgrade 1 > /dev/null 2>&1 || true

python3 - "$work/report/report.json" <<'CHECK'
import json, pathlib, sys

claims = {claim["claim_id"]: claim for claim in
          json.loads(pathlib.Path(sys.argv[1]).read_text())["claims"]}
inside = claims["inside#ensure1"]
outside = claims["outside#ensure1"]

# Inside the proved range the bounded conclusion is inherited, within budget.
assert inside["policy_result"] == "accepted_with_downgrade", inside
assert inside["effective_level"] == "bounded_proved", inside

# Outside it, nothing is inherited: 101 is not covered by a proof for 0..100.
# The verdict is unknown, not violated: the property was not refuted, it simply
# has no evidence here.
assert outside["policy_result"] == "unknown", outside
assert outside["effective_level"] == "none", outside
text = " ".join(outside["assumptions"])
assert "only for the range it states" in text, outside
assert "0 <= amount <= 1000" in text, outside
assert "in [0, 100]" in text, outside
CHECK

echo "bounded scope checks passed"

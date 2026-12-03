#!/usr/bin/env bash
# Trusted declarations are gated separately from evidence strength: the report
# shows the boundary and its audit state, and policy decides whether the result
# stands.
set -euo pipefail

root=$(cd -- "$(dirname -- "$0")/../.." && pwd)
driver=${1:?driver path}
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

cat > "$work/module.mlir" <<'MLIR'
func.func @normalize(%value: !vv.int) -> !vv.int attributes {vv.target = "bounded_proved", vv.domain = "value >= 0"} {
  %zero = vv.int.const 0
  %ok = vv.cmp %zero, %value {predicate = "sle"} : !vv.int, !vv.int
  vv.ensure %ok result %value : !vv.int loc("ledger.py":21:5)
  return %value : !vv.int
}
MLIR

cat > "$work/backend.sh" <<'BACKEND'
#!/usr/bin/env bash
set -euo pipefail
claim=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["claim_id"])' "$1")
status=${AUDIT_STATUS-approved}
digest=${AUDIT_DIGEST-sha256:abc}
cat > "$3" <<JSON
{"schema": "veryveri.result", "version": 1, "claim_id": "$claim",
 "kind": "bounded_proved", "level": "bounded_proved",
 "checker": {"name": "scripted", "version": "1"},
 "scope": "value >= 0", "completion": "complete",
 "trusted_scopes": [{"location": "ledger/native_bridge.py:84",
                     "contract": "ensure normalized(result)",
                     "audit_status": "$status", "digest": "$digest",
                     "reason": "native normalization is not analysable"}],
 "assumptions": [], "obligations": [], "coverage_gaps": [], "errors": []}
JSON
BACKEND
chmod +x "$work/backend.sh"

run() {
  local mode=$1 expected=$2
  local out="$work/report-$mode"
  set +e
  "$driver" "$work/module.mlir" --out "$out" --backend "$work/backend.sh" --trust "$mode" > /dev/null 2>&1
  local status=$?
  set -e
  python3 - "$out/report.json" "$expected" <<'CHECK'
import json, pathlib, sys

report = json.loads(pathlib.Path(sys.argv[1]).read_text())
claim = report["claims"][0]
expected = sys.argv[2]
assert claim["policy_result"] == expected, claim
if expected in {"satisfied", "accepted_with_downgrade", "unsafe"}:
    scopes = claim["trusted_scopes"]
    assert len(scopes) == 1, claim
    assert scopes[0]["location"] == "ledger/native_bridge.py:84", scopes
    assert scopes[0]["audit_status"] == "approved", scopes
    paths = claim["risk_paths"]
    assert paths and "native_bridge.py:84" in paths[0], claim
CHECK
}

run allow satisfied
run deny violated
run strict satisfied

AUDIT_STATUS=pending "$driver" "$work/module.mlir" --out "$work/report-pending" \
  --backend "$work/backend.sh" --trust strict > /dev/null 2>&1 && {
    echo "strict mode accepted a pending audit" >&2
    exit 1
  }

AUDIT_DIGEST="" AUDIT_STATUS=approved "$driver" "$work/module.mlir" \
  --out "$work/report-nodigest" --backend "$work/backend.sh" --trust strict \
  > /dev/null 2>&1 && {
    echo "strict mode accepted an audit with no digest" >&2
    exit 1
  }

echo "trust policy checks passed"

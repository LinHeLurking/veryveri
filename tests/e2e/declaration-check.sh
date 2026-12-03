#!/usr/bin/env bash
# A trusted declaration is a premise, not a proof: the report shows it as such,
# and the trust policy decides whether a consumer may rely on it.
set -euo pipefail

root=$(cd -- "$(dirname -- "$0")/../.." && pwd)
driver=${1:?driver path}
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

cat > "$work/module.mlir" <<'MLIR'
func.func @f(%x: !vv.int) attributes {vv.target = "unsafe_proved"} {
  %z = vv.int.const 0
  vv.trust_scope attributes {contract = "ensure result >= 0", reason = "native normalization", audit_status = "approved", audit_digest = "sha256:abc"} {
    %ok = vv.cmp %x, %z {predicate = "sge"} : !vv.int, !vv.int
    vv.ensure %ok result %x : !vv.int loc("ledger.py":21:5)
    vv.yield
  } loc("native_bridge.py":84:5)
  return
}
MLIR

run() {
  local mode=$1 expected=$2
  local out="$work/report-$mode"
  set +e
  "$driver" "$work/module.mlir" --out "$out" --trust "$mode" > /dev/null 2>&1
  local status=$?
  set -e
  python3 - "$out/report.json" "$expected" <<'CHECK'
import json, pathlib, sys

claim = json.loads(pathlib.Path(sys.argv[1]).read_text())["claims"][0]
expected = sys.argv[2]
assert claim["policy_result"] == expected, claim
if expected == "unsafe":
    # The declaration has no strength of its own; the risk path is what the
    # report offers instead.
    assert claim["own_level"] is None and claim["effective_level"] is None, claim
    assert claim["risk_paths"], claim
    assert "native_bridge.py:84" in claim["risk_paths"][0], claim
    assert claim["trusted_scopes"][0]["audit_status"] == "approved", claim
CHECK
}

run allow unsafe
run deny violated
run strict unsafe

# Strict mode with a pending audit is a violation.
sed 's/audit_status = "approved"/audit_status = "pending"/' \
  "$work/module.mlir" > "$work/pending.mlir"
set +e
"$driver" "$work/pending.mlir" --out "$work/report-pending" --trust strict > /dev/null 2>&1
pending_status=$?
set -e
[[ $pending_status -eq 1 ]] || { echo "strict mode accepted a pending audit" >&2; exit 1; }

echo "declaration checks passed"

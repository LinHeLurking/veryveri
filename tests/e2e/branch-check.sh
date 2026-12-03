#!/usr/bin/env bash
# A property that branches yields one claim per branch, each with its own
# verdict: a correct implementation proves both, and breaking one branch turns
# only that branch's claim into a violation.
set -euo pipefail

root=$(cd -- "$(dirname -- "$0")/../.." && pwd)
frontend=${1:?frontend path}
driver=${2:?driver path}
backend=${3:?lean backend path}
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

run_case() {
  local name=$1 negative=$2 expect=$3
  cat > "$work/$name.cpp" <<EOF
#include <veryveri/verification.h>
int classify(int x) { return x > 0 ? 1 : $negative; }
V_VERIFY_PROPERTY("branches", (int x)) {
  V_REQUIRE(x != 0);
  if (x > 0) {
    V_ENSURE(classify(x) == 1);
  } else {
    V_ENSURE(classify(x) == -1);
  }
}
EOF
  cat > "$work/$name.json" <<EOF
[{"directory": "$work", "file": "$work/$name.cpp", "arguments": ["clang++", "-std=c++17", "-fsyntax-only", "-I$root/include", "-I/data/toolchain/llvm/include", "$work/$name.cpp"]}]
EOF
  "$frontend" --compile-db "$work/$name.json" --source "$work/$name.cpp" --out "$work/$name.mlir" 2> /dev/null

  set +e
  "$driver" "$work/$name.mlir" --out "$work/$name-report" --logic-backend "$backend" --target proved > /dev/null 2>&1
  local status=$?
  set -e

  python3 - "$work/$name-report/report.json" "$expect" "$status" <<'CHECK'
import json, pathlib, sys

report = json.loads(pathlib.Path(sys.argv[1]).read_text())
expect, status = sys.argv[2], int(sys.argv[3])
claims = {claim["claim_id"]: claim for claim in report["claims"]}
assert sorted(claims) == ["branches#ensure1", "branches#ensure2"], sorted(claims)
first, second = claims["branches#ensure1"], claims["branches#ensure2"]
assert first["policy_result"] == "satisfied", first
if expect == "proved":
    assert second["policy_result"] == "satisfied", second
    assert second["effective_level"] == "proved", second
    assert status == 0, status
else:
    assert second["policy_result"] == "violated", second
    assert status == 1, status
CHECK
}

run_case correct -1 proved
run_case broken 1 violated

echo "branch checks passed"

#!/usr/bin/env bash
# Bootstrap: the native core is checked with the same frontend, driver and
# backend a project uses.
#
# What this measures today:
#   * the C++ frontend parses real core sources and emits a module the shared
#     IR accepts;
#   * every `V_ENSURE` becomes its own claim in the report;
#   * the cross-function ordering property is proved: `strengthRank` lowers to
#     a switch CFG, and the Lean backend inlines the multi-block callee
#     (branch conditions, block arguments and the unreachable path);
#   * each construct the frontend cannot model yet is a located gap, and a
#     claim whose prefix runs through one is `unknown` — never `proved`.
#
# The remaining blocker is the gate's `GateOutcome`/`std::vector` path, which
# the frontend does not lower yet; its gap must keep naming the construct and
# its source location.
set -euo pipefail

root=$(cd -- "$(dirname -- "$0")/../.." && pwd)
frontend=${1:?frontend path}
driver=${2:?driver path}
backend=${3:?lean backend path}
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

cat > "$work/compile_commands.json" <<EOF
[
  {
    "directory": "$root",
    "file": "$root/tests/bootstrap/bootstrap.verify.cpp",
    "arguments": [
      "clang++", "-std=c++17", "-fsyntax-only",
      "-I$root/include", "-I$root", "-I$root/build",
      "-I/data/toolchain/llvm/include",
      "$root/tests/bootstrap/bootstrap.verify.cpp"
    ]
  }
]
EOF

"$frontend" --compile-db "$work/compile_commands.json" \
  --source "$root/tests/bootstrap/bootstrap.verify.cpp" \
  --out "$work/module.mlir" 2> "$work/frontend.log"

# The shared IR is the contract: the module must parse and verify.
"$root/build/tools/veryveri-opt/veryveri-opt" "$work/module.mlir" -o /dev/null

"$driver" "$work/module.mlir" --out "$work/report" \
  --logic-backend "$backend" --target proved || true

python3 - "$work/report/report.json" <<'CHECK'
import json, pathlib, sys

report = json.loads(pathlib.Path(sys.argv[1]).read_text())
claims = report["claims"]

ids = [claim["claim_id"] for claim in claims]
assert ids == [
    "proved_outranks_bounded_and_bounded_outranks_runtime#ensure1",
    "proved_outranks_bounded_and_bounded_outranks_runtime#ensure2",
    "evidence_at_the_target_level_is_satisfied#ensure1",
], ids

# The ordering property is a cross-function proof: `strengthRank` returns from
# a switch CFG, and the backend inlines it.  Both clauses must be proved on the
# declared input domain.
for ordering in claims[:2]:
    assert ordering["policy_result"] == "satisfied", ordering
    assert ordering["effective_level"] == "proved", ordering
    assert ordering["target_level"] == "proved", ordering
    assert ordering["coverage_gaps"] == [], ordering
    assert not ordering["obligations"], ordering

# A claim that did not reach a conclusion must name what is missing and where;
# silence is the failure mode this whole design refuses.  The gate is blocked
# today by the diagnostic-message branch of `gate()` (string concatenation and
# an early-return loop), which the frontend records as located gaps.
gate = claims[2]
assert gate["policy_result"] != "satisfied", gate
gate_text = " ".join(gate["obligations"] + gate["coverage_gaps"])
assert gate_text.strip(), gate
assert "Evidence.cpp:" in gate_text, gate
# The paths that do not reach those constructs are already decided: the helper
# returns early on a counterexample or a tool error, and both are proved.
paths = gate["paths"]
assert paths, gate
assert sum(1 for path in paths if path["verdict"] == "proved") >= 2, paths
assert any(path["verdict"] != "proved" for path in paths), paths

print("bootstrap checks passed: ordering proved, gate gap located")
CHECK

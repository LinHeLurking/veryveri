#!/usr/bin/env bash
# Bootstrap: the native core is checked with the same frontend, driver and
# backend a project uses.
#
# What this measures today:
#   * the C++ frontend parses real core sources and emits a module the shared
#     IR accepts;
#   * every `V_ENSURE` becomes its own claim in the report;
#   * each construct the frontend cannot model yet is a located gap, and a
#     claim whose prefix runs through one is `unknown` — never `proved`.
#
# The blocking construct found here is the signal the design asks for
# ("首版优先级由自举报告中真实阻断的 C++ 构造决定").  The frontend learned the
# enum `switch` in `strengthRank`; the remaining blocker is the Lean backend's
# refusal to inline a callee with more than one block.  When that lands this
# script's expected verdict flips from `unknown` to `proved`, as a visible
# change rather than a silent one.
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
  --logic-backend "$backend" --target proved > /dev/null || true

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

# A claim that did not reach a conclusion must name what is missing and where;
# silence is the failure mode this whole design refuses.
for claim in claims:
    assert claim["policy_result"] != "satisfied", claim
    text = " ".join(claim["obligations"] + claim["coverage_gaps"])
    assert text.strip(), claim
    assert ".cpp:" in text, claim

# The ordering property is now lowered by the frontend; what blocks it is the
# backend's refusal to inline a callee whose body has more than one block
# (`strengthRank` returns from every switch case).  The gap still names the
# callee, so the reader knows which implementation is unmodelled.
ordering = claims[0]
gap = " ".join(ordering["coverage_gaps"])
assert "multiple blocks" in gap, ordering

# The gate property is blocked earlier, when the frontend meets std::vector.
gate = claims[2]
gate_gap = " ".join(gate["coverage_gaps"])
assert "GateOutcome" in gate_gap or "GateInput" in gate_gap or "vector" in gate_gap, gate

print("bootstrap checks passed (gaps are explicit and located)")
CHECK

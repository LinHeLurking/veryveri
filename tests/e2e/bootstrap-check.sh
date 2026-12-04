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

# The project's own compilation database, with one entry added for the
# verification file.  That is what lets the frontend follow `gate` and
# `strengthRank` into their translation units instead of the file re-including
# production sources.
python3 - "$root" "$work/compile_commands.json" <<'PY'
import json, os, sys

root, out = sys.argv[1], sys.argv[2]
source = os.path.join(root, "build", "compile_commands.json")
entries = json.load(open(source))
target = os.path.join(root, "tests", "bootstrap", "bootstrap.verify.cpp")
entries.append({
    "directory": root,
    "file": target,
    "arguments": ["clang++", "-std=c++17", "-fsyntax-only",
                  "-I" + os.path.join(root, "include"),
                  "-I" + root, "-I" + os.path.join(root, "build"),
                  "-I/data/toolchain/llvm/include", target],
})
json.dump(entries, open(out, "w"))
PY

"$frontend" --compile-db "$work/compile_commands.json" \
  --source "$root/tests/bootstrap/bootstrap.verify.cpp" \
  --out "$work/module.mlir" 2> "$work/frontend.log"

# The shared IR is the contract: the module must parse and verify.
"$root/build/tools/veryveri-opt/veryveri-opt" "$work/module.mlir" -o /dev/null

"$driver" "$work/module.mlir" --out "$work/report" \
  --logic-backend "$backend" --target proved || true

python3 - "$work/report/report.json" "$work/frontend.log" "$work/module.mlir" <<'CHECK'
import json, pathlib, sys

report = json.loads(pathlib.Path(sys.argv[1]).read_text())
claims = report["claims"]

ids = [claim["claim_id"] for claim in claims]
assert ids == [
    "proved_outranks_bounded_and_bounded_outranks_runtime#ensure1",
    "proved_outranks_bounded_and_bounded_outranks_runtime#ensure2",
    "a_counterexample_is_always_a_violation#ensure1",
    "a_checker_failure_is_never_a_verdict#ensure1",
], ids

# The ordering property is a cross-function proof: each helper calls
# `strengthRank`, whose body is a switch returning from every case, and the
# frontend reached that body across translation units.
for ordering in claims[:2]:
    assert ordering["policy_result"] == "satisfied", ordering
    assert ordering["effective_level"] == "proved", ordering
    assert ordering["coverage_gaps"] == [], ordering
    assert not ordering["obligations"], ordering

# The two gate contracts are symbolic: a `require` names the branch they are
# about, and the clause states what holds there.  Both are decided by the
# kernel on the real control flow of `gate`, not by evaluating constants.
for contract in claims[2:]:
    assert contract["policy_result"] == "satisfied", contract
    assert contract["effective_level"] == "proved", contract
    assert contract["coverage_gaps"] == [], contract
    assert not contract["obligations"], contract

# The early-return loop over trusted scopes in `gate` is a search: it leaves on a
# condition and carries nothing from one iteration to the next, so the frontend
# lowers it to `vv.any` and the writes on its exit branch belong to the path
# that takes it.  It is therefore no longer a gap, and a regression that turns it
# back into one - or that drops the loop silently - fails here.
log = pathlib.Path(sys.argv[2]).read_text()
module = pathlib.Path(sys.argv[3]).read_text()
assert "Evidence.cpp:78" not in log, log[-600:]
gaps = [line for line in log.splitlines() if "gap:" in line]
assert not gaps, gaps
assert "vv.any" in module, "the trusted-scope search must be lowered, not dropped"

print("bootstrap checks passed: ordering and both gate contracts proved; the trusted-scope loop is lowered to vv.any with no gap")
CHECK

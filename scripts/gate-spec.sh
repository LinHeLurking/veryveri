#!/usr/bin/env bash
# Report the state of the `gate` specification without running the whole suite.
#
# Each property in tests/bootstrap/bootstrap.verify.cpp is one claim.  This
# script prints its verdict and, when it is not proved, the first thing that
# stopped it, so work on the backend can be driven by the specification rather
# than by which tests happen to exist.
set -euo pipefail

root=$(cd -- "$(dirname -- "$0")/.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

python3 - "$root" "$work/compile_commands.json" <<'PY'
import json, os, sys

root, out = sys.argv[1], sys.argv[2]
entries = json.load(open(os.path.join(root, "build", "compile_commands.json")))
target = os.path.join(root, "tests", "bootstrap", "bootstrap.verify.cpp")
entries.append({"directory": root, "file": target,
                "arguments": ["clang++", "-std=c++17", "-fsyntax-only",
                              "-I" + os.path.join(root, "include"), "-I" + root,
                              "-I" + os.path.join(root, "build"),
                              "-I/data/toolchain/llvm/include", target]})
json.dump(entries, open(out, "w"))
PY

"$root/build/frontends/cpp/veryveri-cc" --compile-db "$work/compile_commands.json" \
  --source "$root/tests/bootstrap/bootstrap.verify.cpp" --out "$work/m.mlir" 2> "$work/frontend.log"

gaps=$(grep -c 'gap:' "$work/frontend.log" || true)
[[ $gaps == 0 ]] || { echo "frontend reported $gaps gap(s):"; grep 'gap:' "$work/frontend.log" | sed 's/^/  /'; }

"$root/build/tools/veryveri-verify/veryveri-verify" "$work/m.mlir" --out "$work/report" \
  --logic-backend "$root/build/backends/lean/veryveri-lean" --target proved > "$work/verdicts" 2>&1 || true

python3 - "$work/report/report.json" <<'PY'
import json, pathlib, sys, textwrap

claims = json.loads(pathlib.Path(sys.argv[1]).read_text())["claims"]
width = max(len(claim["claim_id"]) for claim in claims)
proved = 0
for claim in claims:
    verdict = claim["policy_result"]
    if verdict == "satisfied":
        proved += 1
        print(f"{claim['claim_id']:<{width}}  proved")
        continue
    blocker = (claim["coverage_gaps"] or claim["obligations"] or ["no reason reported"])[0]
    print(f"{claim['claim_id']:<{width}}  {verdict}")
    for line in textwrap.wrap(blocker, 100):
        print(f"{'':<{width}}    {line}")
print(f"\n{proved} of {len(claims)} properties proved")
PY

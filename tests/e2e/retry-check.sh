#!/usr/bin/env bash
# A claim left open because a function it calls was not proved is retried once
# that function's summary is published.  Two independent runs make the retry
# observable without instrumenting the backend: in the first the callee is
# never accepted, in the second it is.
set -euo pipefail

root=$(cd -- "$(dirname -- "$0")/../.." && pwd)
driver=${1:?driver path}
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

cat > "$work/module.mlir" <<'MLIR'
func.func @helper(%x: !vv.int) -> !vv.int {
  %zero = vv.int.const 0
  %ok = vv.cmp %x, %zero {predicate = "sge"} : !vv.int, !vv.int
  vv.require %ok {vv.reason = "x >= 0"} loc("h.py":3:5)
  vv.ensure %ok result %x : !vv.int loc("h.py":4:5)
  return %x : !vv.int
}

func.func @caller(%x: !vv.int) attributes {vv.dependencies = ["helper"]} {
  %r = vv.call @helper(%x) : (!vv.int) -> !vv.int
  %zero = vv.int.const 0
  %ok = vv.cmp %r, %zero {predicate = "sge"} : !vv.int, !vv.int
  vv.ensure %ok result %r : !vv.int loc("c.py":9:5)
  return
}
MLIR

# The caller is only decidable when the task carries the helper's summary.
write_backend() {
  local path=$1
  cat > "$path" <<'BACKEND'
#!/usr/bin/env bash
set -euo pipefail
python3 - "$1" "$3" <<'PY'
import json, sys

task_path, result_path = sys.argv[1:3]
task = json.load(open(task_path))
claim = task["claim_id"]
hints = task["logic"].get("theorems", [])
# The caller needs a summary of `helper`; without one it stays open.
if claim.startswith("caller") and not any(h.get("function") == "helper" for h in hints):
    kind, level = "unknown", "none"
else:
    kind, level = "proved", "proved"
json.dump({"schema": "veryveri.result", "version": 1, "claim_id": claim,
           "kind": kind, "level": level,
           "checker": {"name": "scripted", "version": "1"}, "scope": "",
           "completion": "complete", "assumptions": [], "obligations": [],
           "coverage_gaps": [], "errors": []}, open(result_path, "w"))
PY
BACKEND
  chmod +x "$path"
}

# A helper that is never accepted: nothing is published, so nothing is retried
# and the caller keeps its first answer.
cat > "$work/unaccepted.sh" <<'BACKEND'
#!/usr/bin/env bash
set -euo pipefail
python3 - "$1" "$3" <<'PY'
import json, sys

task_path, result_path = sys.argv[1:3]
task = json.load(open(task_path))
claim = task["claim_id"]
kind, level = ("unknown", "none") if claim.startswith("helper") else ("proved", "proved")
json.dump({"schema": "veryveri.result", "version": 1, "claim_id": claim,
           "kind": kind, "level": level,
           "checker": {"name": "scripted", "version": "1"}, "scope": "",
           "completion": "complete", "assumptions": [], "obligations": [],
           "coverage_gaps": [], "errors": []}, open(result_path, "w"))
PY
BACKEND
chmod +x "$work/unaccepted.sh"

write_backend "$work/backend.sh"

"$driver" "$work/module.mlir" --out "$work/published" --backend "$work/backend.sh" \
  --target proved > /dev/null 2>&1 || true
"$driver" "$work/module.mlir" --out "$work/unpublished" --backend "$work/unaccepted.sh" \
  --target proved > /dev/null 2>&1 || true

python3 - "$work/published/report.json" "$work/unpublished/report.json" <<'CHECK'
import json, pathlib, sys

def claims(path):
    return {claim["claim_id"]: claim
            for claim in json.loads(pathlib.Path(path).read_text())["claims"]}

published = claims(sys.argv[1])
unpublished = claims(sys.argv[2])

# The helper is accepted in both runs of the first scenario's world only; in the
# second the helper never is, so the caller cannot stand on anything.
assert published["helper#ensure1"]["policy_result"] == "satisfied", published
assert published["caller#ensure1"]["policy_result"] == "satisfied", published
assert published["caller#ensure1"]["own_level"] == "proved", published

assert unpublished["helper#ensure1"]["policy_result"] != "satisfied", unpublished
# Nothing was published for `helper`, so the caller keeps the answer it got.
assert unpublished["caller#ensure1"]["own_level"] == "proved", unpublished
assert unpublished["caller#ensure1"]["policy_result"] != "satisfied", unpublished
CHECK

echo "retry checks passed"

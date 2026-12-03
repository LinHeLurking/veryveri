#!/usr/bin/env bash
# The Python entry, installed the way a project installs it.
#
# `pip install <repo>` provides both the declaration surface (`from veryveri
# import v`) and the pytest plugin.  A downstream project's verification file
# is collected without being imported, an ordinary pytest test in the same
# project still runs, and breaking the implementation turns the property's test
# item red while the ordinary test keeps its own verdict.
set -euo pipefail

root=$(cd -- "$(dirname -- "$0")/../.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

site="$work/site"
# Install from a copy of the package sources: building in the repository would
# leave egg-info behind, which makes every later pytest run load the plugin
# entry point from an importable-nothing checkout.
package="$work/package"
mkdir -p "$package"
cp "$root/pyproject.toml" "$package/"
cp -r "$root/veryveri" "$package/"
mkdir -p "$package/frontends/python"
cp -r "$root/frontends/python/veryveri_frontend" "$package/frontends/python/"

python3 -m pip install --quiet --no-build-isolation --no-deps \
  --target "$site" "$package"

project="$work/project"
cp -r "$root/tests/install/python-project" "$project"

export PYTHONPATH="$site"
export VERYVERI_VERIFY="$root/build/tools/veryveri-verify/veryveri-verify --logic-backend $root/build/backends/lean/veryveri-lean --target proved"

cd "$project"
python3 -m pytest -q . > "$work/pass.log" 2>&1 || {
  echo "expected the correct implementation to pass" >&2
  cat "$work/pass.log" >&2
  exit 1
}
grep -q "2 passed" "$work/pass.log" || {
  echo "expected the verification property and the ordinary test to run" >&2
  cat "$work/pass.log" >&2
  exit 1
}

python3 - ledger.py <<'MUTATE'
import pathlib, sys
path = pathlib.Path(sys.argv[1])
text = path.read_text()
mutated = text.replace("return balance - amount", "return balance + amount")
assert mutated != text, "the mutation did not apply"
path.write_text(mutated)
MUTATE

set +e
python3 -m pytest -q . > "$work/fail.log" 2>&1
status=$?
set -e

if [[ $status -eq 0 ]]; then
  echo "expected the mutated implementation to fail" >&2
  cat "$work/fail.log" >&2
  exit 1
fi
grep -q "withdraw_spec" "$work/fail.log" || {
  echo "the failing run did not name the property" >&2
  cat "$work/fail.log" >&2
  exit 1
}
# The verdicts are per item: the property is reported as its own failure with
# its own reason, and the ordinary test keeps its own verdict (here it also
# fails, because the mutation changes the value it asserts on).
grep -q "ledger.verify.py::withdraw_spec" "$work/fail.log" || {
  echo "the property was not reported as a separate failing item" >&2
  cat "$work/fail.log" >&2
  exit 1
}
grep -q "verdict: violated\|verdict: unknown" "$work/fail.log" || {
  echo "the failing property did not state why" >&2
  cat "$work/fail.log" >&2
  exit 1
}

echo "python install check passed: property collected, mutation fails, ordinary test unaffected"

#!/usr/bin/env bash
# The installed package is exercised the way a downstream project uses it.
#
# The run does not use the build tree: it installs VeryVeri into a prefix,
# configures an independent CMake project against that prefix, builds it, and
# runs its verification program.  The program must pass on the correct
# implementation and fail after the implementation is changed to violate the
# property — the same test, the same command, a different body.
set -euo pipefail

root=$(cd -- "$(dirname -- "$0")/../.." && pwd)
toolchain=${LLVM_PREFIX:-/data/toolchain/llvm}
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

prefix="$work/prefix"
cmake --install "$root/build" --prefix "$prefix" > /dev/null

project="$work/project"
cp -r "$root/tests/install/cmake-project" "$project"

cmake -S "$project" -B "$work/project-build" -G Ninja \
  -DCMAKE_PREFIX_PATH="$prefix" \
  -DMLIR_DIR="$toolchain/lib/cmake/mlir" \
  -DLLVM_DIR="$toolchain/lib/cmake/llvm" > /dev/null
ninja -C "$work/project-build" -j 16 > /dev/null

export VERYVERI_FRONTEND="$root/build/frontends/cpp/veryveri-cc"
export VERYVERI_VERIFY="$root/build/tools/veryveri-verify/veryveri-verify --logic-backend $root/build/backends/lean/veryveri-lean --target proved"

cd "$work/project-build"
./ledger_verify > "$work/pass.log" 2>&1 || {
  echo "expected the correct implementation to pass" >&2
  cat "$work/pass.log" >&2
  exit 1
}
grep -q "PASSED" "$work/pass.log" || {
  echo "the program did not report a passing claim" >&2
  cat "$work/pass.log" >&2
  exit 1
}

# Break the implementation: the property it promised no longer holds.
python3 - "$project/ledger.cpp" <<'MUTATE'
import pathlib, sys
path = pathlib.Path(sys.argv[1])
text = path.read_text()
mutated = text.replace("updated.balance = account.balance - amount;",
                       "updated.balance = account.balance + amount;")
assert mutated != text, "the mutation did not apply"
path.write_text(mutated)
MUTATE

ninja -C "$work/project-build" -j 16 > /dev/null

set +e
./ledger_verify > "$work/fail.log" 2>&1
status=$?
set -e

if [[ $status -eq 0 ]]; then
  echo "expected the mutated implementation to fail" >&2
  cat "$work/fail.log" >&2
  exit 1
fi
grep -q "FAILED" "$work/fail.log" || {
  echo "the mutated run did not report a failing claim" >&2
  cat "$work/fail.log" >&2
  exit 1
}
grep -q "violated\|unknown" "$work/fail.log" || {
  echo "the failing claim did not say why" >&2
  cat "$work/fail.log" >&2
  exit 1
}

echo "install check passed: correct implementation passes, mutation fails"

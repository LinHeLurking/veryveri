#!/usr/bin/env bash
# Configure the native core against the pinned LLVM/MLIR/Clang toolchain.
#
# The version is fixed in toolchain.env: a different MLIR changes operation
# semantics and bytecode, so the build refuses to guess which one to use.
set -euo pipefail

root=$(cd -- "$(dirname -- "$0")/.." && pwd)
toolchain=${LLVM_PREFIX:-/data/toolchain/llvm}
build=${1:-"$root/build"}

cmake -S "$root" -B "$build" -G Ninja \
  -DMLIR_DIR="$toolchain/lib/cmake/mlir" \
  -DLLVM_DIR="$toolchain/lib/cmake/llvm" \
  -DClang_DIR="$toolchain/lib/cmake/clang" \
  -DCLANG_DIR="$toolchain/lib/cmake/clang" \
  -DCMAKE_EXPORT_COMPILE_COMMANDS=ON \
  -DCMAKE_INSTALL_LIBDIR=lib

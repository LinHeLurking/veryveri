#!/usr/bin/env bash
# Build the pinned LLVM/MLIR/Clang toolchain from source.
#
# The core is tied to one LLVM release: MLIR operation semantics, bytecode and
# dialect registration all move between releases, so the version is fixed in
# toolchain.env and this script refuses to guess.  Build parallelism is capped
# on purpose; the machine is shared with the rest of the project's work.
set -euo pipefail

root=$(cd -- "$(dirname -- "$0")/.." && pwd)
# shellcheck disable=SC1091
source "$root/toolchain.env"

jobs=${JOBS:-48}
link_jobs=${LINK_JOBS:-6}
tag=${LLVM_TAG:?LLVM_TAG must be set in toolchain.env}
prefix=${LLVM_PREFIX:?LLVM_PREFIX must be set in toolchain.env}
version=${tag#llvmorg-}

work=$(dirname -- "$prefix")
src="$work/llvm-project"
build="$work/build-llvm"

mkdir -p "$work"

if [[ ! -d "$src" ]]; then
  tarball="$work/llvm-project-$version.src.tar.xz"
  if [[ ! -f "$tarball" ]]; then
    curl --fail --location --retry 3 \
      "https://github.com/llvm/llvm-project/releases/download/$tag/llvm-project-$version.src.tar.xz" \
      --output "$tarball.part"
    mv "$tarball.part" "$tarball"
  fi
  tar -xf "$tarball" -C "$work"
  mv "$work/llvm-project-$version.src" "$src"
fi

cmake -S "$src/llvm" -B "$build" -G Ninja \
  -DCMAKE_BUILD_TYPE=Release \
  -DCMAKE_INSTALL_PREFIX="$prefix" \
  -DLLVM_ENABLE_PROJECTS="clang;mlir" \
  -DLLVM_TARGETS_TO_BUILD="X86" \
  -DLLVM_ENABLE_ASSERTIONS=ON \
  -DLLVM_INCLUDE_TESTS=OFF \
  -DLLVM_INCLUDE_EXAMPLES=OFF \
  -DLLVM_INCLUDE_BENCHMARKS=OFF \
  -DLLVM_INCLUDE_DOCS=OFF \
  -DLLVM_ENABLE_ZSTD=OFF \
  -DLLVM_ENABLE_ZLIB=OFF \
  -DLLVM_ENABLE_TERMINFO=OFF \
  -DLLVM_ENABLE_LIBXML2=OFF \
  -DCLANG_INCLUDE_TESTS=OFF \
  -DMLIR_INCLUDE_TESTS=OFF \
  -DMLIR_INCLUDE_INTEGRATION_TESTS=OFF \
  -DLLVM_PARALLEL_LINK_JOBS="$link_jobs"

ninja -C "$build" -j "$jobs"
ninja -C "$build" install
"$prefix/bin/mlir-opt" --version

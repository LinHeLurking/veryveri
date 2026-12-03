# Development build for the TLC backend only.
#
# The repository's top-level CMakeLists.txt does not include backends/ yet, so
# this file configures exactly what the backend needs (the shared IR, the task
# and result protocol, and the backend itself) into a separate build tree:
#
#   cmake -S backends/tlc/dev -B build-tlc -G Ninja \
#         -DMLIR_DIR=/data/toolchain/llvm/lib/cmake/mlir \
#         -DLLVM_DIR=/data/toolchain/llvm/lib/cmake/llvm
#   ninja -C build-tlc -j 16
#
# Once `add_subdirectory(backends/tlc)` is wired into the top-level build this
# file is redundant and can be deleted.

cmake_minimum_required(VERSION 3.20)
project(veryveri_tlc_dev LANGUAGES C CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)
set(CMAKE_POSITION_INDEPENDENT_CODE ON)

if(NOT CMAKE_BUILD_TYPE AND NOT CMAKE_CONFIGURATION_TYPES)
  set(CMAKE_BUILD_TYPE Release CACHE STRING "Build type" FORCE)
endif()

find_package(MLIR REQUIRED CONFIG)

list(APPEND CMAKE_MODULE_PATH "${MLIR_CMAKE_DIR}")
list(APPEND CMAKE_MODULE_PATH "${LLVM_CMAKE_DIR}")

include(TableGen)
include(AddLLVM)
include(AddMLIR)

include_directories(${LLVM_INCLUDE_DIRS})
include_directories(${MLIR_INCLUDE_DIRS})
include_directories(${CMAKE_CURRENT_SOURCE_DIR}/../../..)
include_directories(${CMAKE_BINARY_DIR})
add_definitions(${LLVM_DEFINITIONS})

add_subdirectory(${CMAKE_CURRENT_SOURCE_DIR}/../../../core
                 ${CMAKE_BINARY_DIR}/core)
add_subdirectory(${CMAKE_CURRENT_SOURCE_DIR}/..
                 ${CMAKE_BINARY_DIR}/backends/tlc)

# The acceptance tests are registered here too, so this build tree can run the
# same `ctest` invocation the wired-in top-level build will run.
enable_testing()
add_subdirectory(${CMAKE_CURRENT_SOURCE_DIR}/../../../tests/tlc
                 ${CMAKE_BINARY_DIR}/tests/tlc)

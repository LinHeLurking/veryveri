# Standalone bootstrap for the Lean backend.
#
# The top-level VeryVeri CMakeLists.txt does not yet add this directory.  Until
# it does, `cmake -S backends/lean -B build-lean` configures a build tree that
# builds the shared core plus this backend, using exactly the pinned MLIR from
# toolchain.env.  When the backend is wired in (`add_subdirectory(backends/lean)`
# from the root project) this file is skipped and the tool is built as part of
# the normal VeryVeri build.
cmake_minimum_required(VERSION 3.20)
project(veryveri-lean-standalone LANGUAGES C CXX)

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
include_directories(${CMAKE_CURRENT_SOURCE_DIR}/../..)
include_directories(${CMAKE_BINARY_DIR})
add_definitions(${LLVM_DEFINITIONS})

# The core is shared with every other frontend/backend; build it in this tree
# so the Lean backend can link the real IR and protocol libraries.
add_subdirectory(${CMAKE_CURRENT_SOURCE_DIR}/../../core
                 ${CMAKE_BINARY_DIR}/core)

# The core's verification driver is what invokes the backend in production.
# It is opt-in because it belongs to the core's build; enable it to exercise the
# real end-to-end path from this tree:
#   cmake -S backends/lean -B build-lean ... -DVERYVERI_BUILD_CORE_TOOLS=ON
option(VERYVERI_BUILD_CORE_TOOLS
       "Build the core tools so the backend can be exercised end to end" OFF)
if(VERYVERI_BUILD_CORE_TOOLS AND
   EXISTS ${CMAKE_CURRENT_SOURCE_DIR}/../../tools/CMakeLists.txt)
  add_subdirectory(${CMAKE_CURRENT_SOURCE_DIR}/../../tools
                   ${CMAKE_BINARY_DIR}/tools)
endif()

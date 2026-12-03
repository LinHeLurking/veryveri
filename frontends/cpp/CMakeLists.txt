# The C++ frontend: clang-based extraction of verification properties into the
# shared vv dialect (core/ir/VeryVeriOps.td).
#
# The frontend only *prints* MLIR text, like frontends/python: the shared IR is
# the contract, its textual form is covered by tests/ir/contracts.mlir, and the
# real consumer (veryveri-opt / veryveri-verify) is the one that validates it.
# That keeps this target free of any dependency on the core's generated
# operation classes; it needs clang's tooling libraries and nothing else.

# The pinned toolchain is selected with CLANG_DIR (see toolchain.env); cmake's
# package lookup uses the mixed-case spelling.
if(DEFINED CLANG_DIR AND NOT DEFINED Clang_DIR)
  set(Clang_DIR "${CLANG_DIR}" CACHE PATH "Clang CMake package directory")
endif()
find_package(Clang REQUIRED CONFIG)

add_executable(veryveri-cc
  CompileDatabase.cpp
  Contract.cpp
  Follow.cpp
  Emitter.cpp
  Lower.cpp
  Properties.cpp
  Types.cpp
  main.cpp
)

target_include_directories(veryveri-cc PRIVATE ${CMAKE_CURRENT_SOURCE_DIR})

# LLVM and clang are built without RTTI; a translation unit that emits typeinfo
# for their polymorphic bases cannot link against them.
if(NOT MSVC)
  target_compile_options(veryveri-cc PRIVATE -fno-rtti)
endif()

target_link_libraries(veryveri-cc PRIVATE
  clangTooling
  clangFrontend
  clangSerialization
  clangDriver
  clangParse
  clangSema
  clangAST
  clangLex
  clangBasic
  LLVMSupport
  LLVMOption
)

set_target_properties(veryveri-cc PROPERTIES
  RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}/frontends/cpp")

# Acceptance tests (tests/cpp).  They are wired here so a single
# `add_subdirectory(frontends/cpp)` in the top-level build is enough; if the
# tests directory is added on its own, the guard keeps it from being configured
# twice.
# This directory is configured before the project's own `enable_testing()`, so
# testing is enabled here; otherwise cmake would not generate the test file that
# links the acceptance tests into the project's test run.
enable_testing()

set(VERYVERI_CPP_TESTS_DIR "${CMAKE_CURRENT_SOURCE_DIR}/../../tests/cpp")
if(VERYVERI_BUILD_TESTS AND EXISTS "${VERYVERI_CPP_TESTS_DIR}/CMakeLists.txt"
   AND NOT TARGET veryveri-cpp-tests)
  add_subdirectory("${VERYVERI_CPP_TESTS_DIR}" "${CMAKE_BINARY_DIR}/tests-cpp")
endif()

# Acceptance tests for the C++ frontend.
#
# Each test runs `veryveri-cc` on a fixture, then runs the real `veryveri-opt`
# on the produced module and asserts on both the module text and veryveri-opt's
# output (see checks.py).  Modules are written under the test's binary
# directory, so a failing run leaves the artifact to read.

# frontends/cpp is configured before the project's own `enable_testing()`, so
# testing is enabled here as well; the command is idempotent and scoped to this
# directory and below.
enable_testing()

find_package(Python3 COMPONENTS Interpreter REQUIRED)

# The repository root, whether this directory is configured from the project or
# on its own.
get_filename_component(VERYVERI_CPP_REPO_ROOT
  "${CMAKE_CURRENT_SOURCE_DIR}/../.." ABSOLUTE)

# The reference consumer: prefer the in-tree target when the whole project is
# being built, and fall back to a prebuilt veryveri-opt otherwise (a frontend-only
# tree can still check its own output against the dialect).
if(TARGET veryveri-opt)
  set(VERYVERI_OPT_EXECUTABLE $<TARGET_FILE:veryveri-opt>)
else()
  find_program(VERYVERI_OPT_EXECUTABLE veryveri-opt
    HINTS "${CMAKE_BINARY_DIR}/tools/veryveri-opt"
          "${VERYVERI_CPP_REPO_ROOT}/build/tools/veryveri-opt")
endif()
if(TARGET veryveri-verify)
  set(VERYVERI_VERIFY_EXECUTABLE $<TARGET_FILE:veryveri-verify>)
else()
  find_program(VERYVERI_VERIFY_EXECUTABLE veryveri-verify
    HINTS "${CMAKE_BINARY_DIR}/tools/veryveri-verify"
          "${VERYVERI_CPP_REPO_ROOT}/build/tools/veryveri-verify")
endif()
# The Lean backend proves the reject clauses; prefer the in-tree target.
if(TARGET veryveri-lean)
  set(VERYVERI_LEAN_EXECUTABLE $<TARGET_FILE:veryveri-lean>)
else()
  find_program(VERYVERI_LEAN_EXECUTABLE veryveri-lean
    HINTS "${CMAKE_BINARY_DIR}/backends/lean"
          "${VERYVERI_CPP_REPO_ROOT}/build/backends/lean")
endif()
if(NOT VERYVERI_LEAN_EXECUTABLE)
  set(VERYVERI_LEAN_EXECUTABLE "-")
endif()
if(NOT VERYVERI_OPT_EXECUTABLE OR NOT VERYVERI_VERIFY_EXECUTABLE)
  message(WARNING
    "tests/cpp: veryveri-opt/veryveri-verify not found; the C++ frontend tests "
    "cannot check their modules and are skipped")
  return()
endif()

# A compilation database with the fixtures' real arguments.  One fixture
# (fallback/extra.cpp) is deliberately missing: the frontend must still parse it
# with documented defaults.
set(VERYVERI_CPP_FIXTURES "${CMAKE_CURRENT_SOURCE_DIR}/fixtures")
set(VERYVERI_CPP_INCLUDE_DIR "${VERYVERI_CPP_REPO_ROOT}/include")
if(NOT EXISTS "${VERYVERI_CPP_INCLUDE_DIR}/veryveri/verification.h")
  get_filename_component(VERYVERI_CPP_INCLUDE_DIR
    "${CMAKE_CURRENT_SOURCE_DIR}/../../include" ABSOLUTE)
endif()

# The recorded commands name the toolchain's own clang++, so the frontend can
# find that toolchain's builtin headers the same way a build would.
find_program(VERYVERI_CPP_CLANGXX clang++
  HINTS "${LLVM_TOOLS_BINARY_DIR}" "${LLVM_DIR}/../../../bin"
        "${CLANG_DIR}/../../../bin" /data/toolchain/llvm/bin)
if(NOT VERYVERI_CPP_CLANGXX)
  set(VERYVERI_CPP_CLANGXX clang++)
endif()

configure_file(
  "${CMAKE_CURRENT_SOURCE_DIR}/compile_commands.json.in"
  "${CMAKE_CURRENT_BINARY_DIR}/compile_commands.json" @ONLY)
# The same translation unit with `-DNDEBUG`: the assert guards are gone.
configure_file(
  "${CMAKE_CURRENT_SOURCE_DIR}/compile_commands_ndebug.json.in"
  "${CMAKE_CURRENT_BINARY_DIR}/compile_commands_ndebug.json" @ONLY)

if(NOT TARGET veryveri-cpp-tests)
  add_custom_target(veryveri-cpp-tests)
endif()

foreach(case withdraw composition unsupported overflow contracts switch separate guards reject sequences strings shortcircuit reject-state loops fallback)
  add_test(NAME vv-cpp-${case}
    COMMAND ${Python3_EXECUTABLE} "${CMAKE_CURRENT_SOURCE_DIR}/checks.py" ${case}
      --cc $<TARGET_FILE:veryveri-cc>
      --opt "${VERYVERI_OPT_EXECUTABLE}"
      --verify "${VERYVERI_VERIFY_EXECUTABLE}"
      --fixtures "${VERYVERI_CPP_FIXTURES}"
      --work "${CMAKE_CURRENT_BINARY_DIR}/${case}"
      --db "${CMAKE_CURRENT_BINARY_DIR}/compile_commands.json"
      --db-ndebug "${CMAKE_CURRENT_BINARY_DIR}/compile_commands_ndebug.json"
      --lean "${VERYVERI_LEAN_EXECUTABLE}")
  set_tests_properties(vv-cpp-${case} PROPERTIES LABELS frontend-cpp)
  add_dependencies(veryveri-cpp-tests veryveri-cc)
endforeach()

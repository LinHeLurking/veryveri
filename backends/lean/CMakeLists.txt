cmake_minimum_required(VERSION 3.20)

#===- CMakeLists.txt - VeryVeri Lean backend ---------------------------===//
#
# Widget: builds the `veryveri-lean` checker.  The core invokes it as
#
#     veryveri-lean <task.json> <module.mlir> <result.json>
#
# following the backend boundary described in docs/mlir-migration.md.
#
# The top-level project does not add this directory yet; see Standalone.cmake
# for the self-contained build tree (`cmake -S backends/lean -B build-lean`).
#
#===----------------------------------------------------------------------===//

if(CMAKE_SOURCE_DIR STREQUAL CMAKE_CURRENT_SOURCE_DIR)
  include(${CMAKE_CURRENT_SOURCE_DIR}/Standalone.cmake)
endif()

set(VERYVERI_LEAN_SOURCES
  main.cpp
  TaskIO.cpp
  LeanTool.cpp
  Translate.cpp
)

add_llvm_executable(veryveri-lean ${VERYVERI_LEAN_SOURCES})
llvm_update_compile_flags(veryveri-lean)
target_compile_definitions(veryveri-lean PRIVATE
  VERYVERI_LEAN_SEMANTICS_PATH="${CMAKE_CURRENT_SOURCE_DIR}/Semantics.lean")
target_link_libraries(veryveri-lean PRIVATE
  VeryVeriIR
  VeryVeriVerification
  MLIRArithDialect
  MLIRControlFlowDialect
  MLIRFuncDialect
  MLIRSCFDialect
  MLIRParser
  MLIRIR
  MLIRSupport
  LLVMSupport
)

mlir_check_all_link_libraries(veryveri-lean)

install(TARGETS veryveri-lean RUNTIME DESTINATION bin)
install(FILES Semantics.lean DESTINATION share/veryveri)

# The protocol regression suite lives in tests/lean.  Register it from here so
# that wiring `add_subdirectory(backends/lean)` also wires the tests.
# Register unless the surrounding project explicitly disabled tests.
if(NOT DEFINED VERYVERI_BUILD_TESTS OR VERYVERI_BUILD_TESTS
   OR CMAKE_SOURCE_DIR STREQUAL CMAKE_CURRENT_SOURCE_DIR)
  enable_testing()
  add_test(NAME vv-lean-cases
    COMMAND python3 ${CMAKE_CURRENT_SOURCE_DIR}/../../tests/lean/run_cases.py
            --tool $<TARGET_FILE:veryveri-lean>)
  set_tests_properties(vv-lean-cases PROPERTIES TIMEOUT 600)
endif()

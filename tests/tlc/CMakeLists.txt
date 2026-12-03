# Acceptance tests for the TLC backend.
#
# Registered from the repository's test tree once `add_subdirectory(backends/tlc)`
# is wired into the top-level build.  The cases are DESIGN §12 and item 4 of
# mlir-migration.md's implementation order; see run_acceptance.py.

find_package(Python3 COMPONENTS Interpreter)
find_program(VERYVERI_JAVA_EXECUTABLE java)

if(NOT Python3_Interpreter_FOUND)
  message(WARNING "veryveri-tlc acceptance tests need python3; none was found")
  return()
endif()

if(NOT VERYVERI_JAVA_EXECUTABLE)
  message(WARNING "veryveri-tlc acceptance tests need a JVM; `java` was not found")
  return()
endif()

if(NOT TARGET veryveri-tlc)
  message(WARNING
    "veryveri-tlc is not a target; add `add_subdirectory(backends/tlc)` before "
    "the test tree")
  return()
endif()

add_test(NAME vv-tlc-acceptance
  COMMAND ${Python3_EXECUTABLE}
          ${CMAKE_CURRENT_SOURCE_DIR}/run_acceptance.py
          --backend $<TARGET_FILE:veryveri-tlc>
  WORKING_DIRECTORY ${CMAKE_CURRENT_SOURCE_DIR}
)
set_tests_properties(vv-tlc-acceptance PROPERTIES TIMEOUT 300)

# Round-trip and verifier tests for the shared IR.
add_test(NAME vv-ir-roundtrip
  COMMAND bash -c "$<TARGET_FILE:veryveri-opt> ${CMAKE_CURRENT_SOURCE_DIR}/ir/contracts.mlir | $<TARGET_FILE:veryveri-opt> -o /dev/null")

add_test(NAME vv-ir-invalid-old
  COMMAND veryveri-opt --verify-diagnostics ${CMAKE_CURRENT_SOURCE_DIR}/ir/invalid-old.mlir)

add_test(NAME vv-ir-invalid-ensure
  COMMAND veryveri-opt --verify-diagnostics ${CMAKE_CURRENT_SOURCE_DIR}/ir/invalid-ensure.mlir)

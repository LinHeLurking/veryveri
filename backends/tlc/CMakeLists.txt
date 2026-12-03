# The TLC backend: a checker process that turns a temporal task and the shared
# IR module into a TLA+ model, runs TLC and returns a result per the protocol.
#
# Wire this directory into the top-level build with
# `add_subdirectory(backends/tlc)` after `add_subdirectory(core)`.

add_llvm_executable(veryveri-tlc
  main.cpp
  Backend.cpp
  Model.cpp
  Tla.cpp
  Tlc.cpp
)
llvm_update_compile_flags(veryveri-tlc)

target_link_libraries(veryveri-tlc PRIVATE
  VeryVeriIR
  VeryVeriVerification
  MLIRArithDialect
  MLIRControlFlowDialect
  MLIRFuncDialect
  MLIRSCFDialect
  MLIRParser
  MLIRSupport
)

mlir_check_all_link_libraries(veryveri-tlc)

add_llvm_executable(veryveri-opt main.cpp)
llvm_update_compile_flags(veryveri-opt)

target_link_libraries(veryveri-opt PRIVATE
  VeryVeriIR
  MLIRArithDialect
  MLIRControlFlowDialect
  MLIRFuncDialect
  MLIRSCFDialect
  MLIROptLib
  MLIRParser
  MLIRSupport
)

mlir_check_all_link_libraries(veryveri-opt)

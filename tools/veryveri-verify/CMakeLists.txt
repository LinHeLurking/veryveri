add_llvm_executable(veryveri-verify main.cpp)
llvm_update_compile_flags(veryveri-verify)

target_link_libraries(veryveri-verify PRIVATE
  VeryVeriIR
  VeryVeriAnalysis
  VeryVeriProofs
  VeryVeriVerification
  VeryVeriEvidence
  MLIRArithDialect
  MLIRControlFlowDialect
  MLIRFuncDialect
  MLIRSCFDialect
  MLIRParser
  MLIRSupport
)

mlir_check_all_link_libraries(veryveri-verify)

add_mlir_library(VeryVeriAnalysis
  Guards.cpp

  LINK_LIBS PUBLIC
  VeryVeriIR
  VeryVeriVerification
  MLIRArithDialect
  MLIRControlFlowDialect
  MLIRFuncDialect
  MLIRSCFDialect
  MLIRIR
  MLIRSupport
)

add_mlir_library(VeryVeriProofs
  TheoremIndex.cpp
  DomainBounds.cpp
  CallSites.cpp

  LINK_LIBS PUBLIC
  VeryVeriIR
  VeryVeriVerification
  MLIRArithDialect
  MLIRFuncDialect
  MLIRIR
  MLIRSupport
)

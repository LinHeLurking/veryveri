add_mlir_library(VeryVeriProofs
  TheoremIndex.cpp

  LINK_LIBS PUBLIC
  VeryVeriVerification
  MLIRIR
  MLIRSupport
)

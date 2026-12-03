add_mlir_library(VeryVeriProofs
  TheoremIndex.cpp
  DomainBounds.cpp

  LINK_LIBS PUBLIC
  VeryVeriVerification
  MLIRIR
  MLIRSupport
)

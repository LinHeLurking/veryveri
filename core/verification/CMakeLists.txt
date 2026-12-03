add_mlir_library(VeryVeriVerification
  Task.cpp
  Result.cpp

  LINK_LIBS PUBLIC
  VeryVeriIR
  MLIRSupport
)

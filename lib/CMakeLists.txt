add_mlir_library(VeryVeriTestLib
  verification.cpp

  LINK_LIBS PUBLIC
  VeryVeriIR
  MLIRSupport
)

target_include_directories(VeryVeriTestLib PUBLIC
  $<BUILD_INTERFACE:${CMAKE_CURRENT_SOURCE_DIR}/../include>)

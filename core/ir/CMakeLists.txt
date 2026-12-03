set(LLVM_TARGET_DEFINITIONS VeryVeriOps.td)
mlir_tablegen(VeryVeriOps.h.inc -gen-op-decls)
mlir_tablegen(VeryVeriOps.cpp.inc -gen-op-defs)
mlir_tablegen(VeryVeriDialect.h.inc -gen-dialect-decls -dialect=vv)
mlir_tablegen(VeryVeriDialect.cpp.inc -gen-dialect-defs -dialect=vv)
mlir_tablegen(VeryVeriTypes.h.inc -gen-typedef-decls -typedefs-dialect=vv)
mlir_tablegen(VeryVeriTypes.cpp.inc -gen-typedef-defs -typedefs-dialect=vv)
add_public_tablegen_target(VeryVeriOpsIncGen)

add_mlir_library(VeryVeriIR
  VeryVeriDialect.cpp
  VeryVeriTypes.cpp
  VeryVeriOps.cpp

  ADDITIONAL_HEADER_DIRS
  ${CMAKE_CURRENT_SOURCE_DIR}

  DEPENDS
  VeryVeriOpsIncGen

  LINK_LIBS PUBLIC
  MLIRIR
  MLIRSupport
  MLIRArithDialect
  MLIRControlFlowDialect
  MLIRFuncDialect
  MLIRSCFDialect
)

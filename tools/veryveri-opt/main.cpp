//===- main.cpp - VeryVeri IR driver -------------------------------------===//
//
// `veryveri-opt` parses, verifies and reproduces the shared IR.  It is the
// reference consumer of the dialect definition: if a frontend emits an
// operation, type or effect the dialect does not define, this tool rejects it
// before any backend sees the module.  Later passes (analysis, judgment
// construction) are registered here as they land.
//
//===----------------------------------------------------------------------===//

#include "core/ir/VeryVeriDialect.h"

#include "mlir/Dialect/Arith/IR/Arith.h"
#include "mlir/Dialect/ControlFlow/IR/ControlFlowOps.h"
#include "mlir/Dialect/Func/IR/FuncOps.h"
#include "mlir/Dialect/SCF/IR/SCF.h"
#include "mlir/Tools/mlir-opt/MlirOptMain.h"

int main(int argc, char **argv) {
  // The shared IR uses a deliberately narrow dialect set: builtin, the
  // control-flow and arithmetic dialects whose semantics match the source
  // languages, and the VeryVeri dialect itself.
  mlir::DialectRegistry registry;
  registry.insert<mlir::arith::ArithDialect, mlir::cf::ControlFlowDialect,
                  mlir::func::FuncDialect, mlir::scf::SCFDialect,
                  veryveri::vv::VeryVeriDialect>();

  return mlir::asMainReturnCode(mlir::MlirOptMain(
      argc, argv, "VeryVeri shared-IR driver\n", registry));
}

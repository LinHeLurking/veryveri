//===- VeryVeriDialect.cpp - VeryVeri dialect -----------------------------===//

#include "core/ir/VeryVeriDialect.h"

#include "core/ir/VeryVeriOps.h"
#include "core/ir/VeryVeriTypes.h"
#include "mlir/Dialect/Arith/IR/Arith.h"
#include "mlir/Dialect/ControlFlow/IR/ControlFlowOps.h"
#include "mlir/Dialect/Func/IR/FuncOps.h"
#include "mlir/Dialect/SCF/IR/SCF.h"
#include "mlir/IR/Builders.h"
#include "mlir/IR/BuiltinAttributes.h"
#include "mlir/IR/DialectImplementation.h"
#include "mlir/IR/OpImplementation.h"
#include "mlir/Interfaces/CallInterfaces.h"
#include "mlir/Interfaces/ControlFlowInterfaces.h"
#include "mlir/Interfaces/SideEffectInterfaces.h"
#include "llvm/ADT/TypeSwitch.h"

using namespace mlir;
using namespace veryveri::vv;

// Pull in the dialect definition generated from VeryVeriDialect.td.
#include "core/ir/VeryVeriDialect.cpp.inc"

void VeryVeriDialect::initialize() {
  registerOperations();
  registerTypes();
}

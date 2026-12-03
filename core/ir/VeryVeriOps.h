//===- VeryVeriOps.h - VeryVeri operations ----------------------*- C++ -*-===//

#ifndef VERYVERI_CORE_IR_VERYVERIOPS_H
#define VERYVERI_CORE_IR_VERYVERIOPS_H

#include "core/ir/VeryVeriDialect.h"
#include "core/ir/VeryVeriTypes.h"
#include "mlir/Bytecode/BytecodeOpInterface.h"
#include "mlir/IR/BuiltinTypes.h"
#include "mlir/IR/OpDefinition.h"
#include "mlir/IR/SymbolTable.h"
#include "mlir/Interfaces/CallInterfaces.h"
#include "mlir/Interfaces/ControlFlowInterfaces.h"
#include "mlir/Interfaces/InferTypeOpInterface.h"
#include "mlir/Interfaces/SideEffectInterfaces.h"

#define GET_OP_CLASSES
#include "core/ir/VeryVeriOps.h.inc"

#endif // VERYVERI_CORE_IR_VERYVERIOPS_H

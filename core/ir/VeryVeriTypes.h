//===- VeryVeriTypes.h - VeryVeri types ------------------------*- C++ -*-===//

#ifndef VERYVERI_CORE_IR_VERYVERITYPES_H
#define VERYVERI_CORE_IR_VERYVERITYPES_H

#include "core/ir/VeryVeriDialect.h"
#include "mlir/IR/BuiltinTypes.h"
#include "mlir/IR/Types.h"

#define GET_TYPEDEF_CLASSES
#include "core/ir/VeryVeriTypes.h.inc"

namespace veryveri::vv {
/// Splits the comma separated field name list of a record type.
::llvm::SmallVector<::llvm::StringRef> getRecordFieldNames(RecordType type);
} // namespace veryveri::vv

#endif // VERYVERI_CORE_IR_VERYVERITYPES_H

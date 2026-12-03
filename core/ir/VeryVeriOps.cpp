//===- VeryVeriOps.cpp - VeryVeri operation definitions ------------------===//

#include "core/ir/VeryVeriOps.h"

#include "mlir/IR/Builders.h"
#include "mlir/IR/BuiltinAttributes.h"
#include "mlir/IR/OpImplementation.h"
#include "llvm/ADT/SmallString.h"

using namespace mlir;
using namespace veryveri::vv;

// Pull in the operation definitions generated from VeryVeriOps.td.
#define GET_OP_CLASSES
#include "core/ir/VeryVeriOps.cpp.inc"

void VeryVeriDialect::registerOperations() {
  addOperations<
#define GET_OP_LIST
#include "core/ir/VeryVeriOps.cpp.inc"
      >();
}

//===----------------------------------------------------------------------===//
// IntConstantOp
//===----------------------------------------------------------------------===//

ParseResult IntConstantOp::parse(OpAsmParser &parser, OperationState &result) {
  APInt literal;
  if (parser.parseInteger(literal))
    return failure();
  if (parser.parseOptionalAttrDict(result.attributes))
    return failure();

  MLIRContext *context = parser.getContext();
  result.addTypes(IntType::get(context));
  SmallString<40> text;
  literal.toString(text, /*Radix=*/10, /*Signed=*/true);
  result.addAttribute("value", StringAttr::get(context, text));
  return success();
}

void IntConstantOp::print(OpAsmPrinter &printer) {
  printer << ' ' << getValue();
  printer.printOptionalAttrDict(getOperation()->getAttrs(),
                                /*elidedAttrs=*/{"value"});
}

//===----------------------------------------------------------------------===//
// EnsureOp
//===----------------------------------------------------------------------===//

LogicalResult EnsureOp::verify() {
  StringRef on = getOn();
  if (on != "return" && on != "reject" && on != "exit")
    return emitOpError() << "expects `on` to be \"return\", \"reject\" or "
                            "\"exit\", got \""
                         << on << "\"";
  return success();
}

//===----------------------------------------------------------------------===//
// OldOp
//===----------------------------------------------------------------------===//

ParseResult OldOp::parse(OpAsmParser &parser, OperationState &result) {
  OpAsmParser::UnresolvedOperand snapshot;
  Type snapshotType;
  if (parser.parseOperand(snapshot) ||
      parser.parseOptionalAttrDict(result.attributes) ||
      parser.parseColonType(snapshotType))
    return failure();
  if (parser.resolveOperand(snapshot, snapshotType, result.operands))
    return failure();

  auto typed = dyn_cast<SnapshotType>(snapshotType);
  if (!typed)
    return parser.emitError(parser.getNameLoc())
           << "expects a snapshot operand, got " << snapshotType;
  result.addTypes(typed.getElementType());
  return success();
}

void OldOp::print(OpAsmPrinter &printer) {
  printer << ' ' << getSnapshot();
  printer.printOptionalAttrDict(getOperation()->getAttrs());
  printer << " : " << getSnapshot().getType();
}

LogicalResult OldOp::verify() {
  auto snapshotType = dyn_cast<SnapshotType>(getSnapshot().getType());
  if (!snapshotType)
    return emitOpError() << "expects a snapshot operand, got "
                         << getSnapshot().getType();
  if (snapshotType.getElementType() != getResult().getType())
    return emitOpError() << "reads a snapshot of "
                         << snapshotType.getElementType() << " as "
                         << getResult().getType();
  return success();
}

//===----------------------------------------------------------------------===//
// SnapshotOp
//===----------------------------------------------------------------------===//

ParseResult SnapshotOp::parse(OpAsmParser &parser, OperationState &result) {
  OpAsmParser::UnresolvedOperand value;
  Type valueType;
  if (parser.parseOperand(value) || parser.parseOptionalAttrDict(result.attributes) ||
      parser.parseColonType(valueType))
    return failure();
  if (parser.resolveOperand(value, valueType, result.operands))
    return failure();
  result.addTypes(SnapshotType::get(valueType.getContext(), valueType));
  return success();
}

void SnapshotOp::print(OpAsmPrinter &printer) {
  printer << ' ' << getValue();
  printer.printOptionalAttrDict(getOperation()->getAttrs());
  printer << " : " << getValue().getType();
}

LogicalResult SnapshotOp::verify() {
  auto snapshotType = cast<SnapshotType>(getSnapshot().getType());
  if (snapshotType.getElementType() != getValue().getType())
    return emitOpError() << "captures a value of type " << getValue().getType()
                         << " but declares " << snapshotType;
  return success();
}

//===- VeryVeriOps.cpp - VeryVeri operation definitions ------------------===//

#include "core/ir/VeryVeriOps.h"

#include "mlir/IR/Builders.h"
#include "mlir/IR/BuiltinAttributes.h"
#include "mlir/IR/OpImplementation.h"
#include "llvm/ADT/SmallString.h"
#include "llvm/ADT/StringSet.h"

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
// CmpOp
//===----------------------------------------------------------------------===//

LogicalResult CmpOp::verify() {
  static const llvm::StringSet<> integerPredicates = {
      "eq", "ne", "slt", "sle", "sgt", "sge"};
  static const llvm::StringSet<> floatPredicates = {"eq",  "ne", "flt",
                                                    "fle", "fgt", "fge"};
  Type type = getLhs().getType();
  bool isFloat = isa<FloatType>(type);
  const llvm::StringSet<> &allowed = isFloat ? floatPredicates
                                             : integerPredicates;
  if (!allowed.contains(getPredicate()))
    return emitOpError() << "does not support the predicate \""
                         << getPredicate() << "\" for " << type;
  return success();
}

//===----------------------------------------------------------------------===//
// Records and containers
//===----------------------------------------------------------------------===//

/// Looks up a field type in a record type, or returns null when the record has
/// no such field.
static Type fieldTypeOf(RecordType record, StringRef name) {
  SmallVector<StringRef> names = getRecordFieldNames(record);
  ArrayRef<Type> types = record.getFieldTypes();
  for (auto [index, field] : llvm::enumerate(names))
    if (field == name)
      return types[index];
  return {};
}

LogicalResult FieldOp::verify() {
  auto record = dyn_cast<RecordType>(getRecord().getType());
  if (!record)
    return emitOpError() << "expects a record operand, got "
                         << getRecord().getType();
  Type fieldType = fieldTypeOf(record, getField());
  if (!fieldType)
    return emitOpError() << "reads field \"" << getField()
                         << "\" that " << record << " does not have";
  if (fieldType != getResult().getType())
    return emitOpError() << "field \"" << getField() << "\" has type "
                         << fieldType << ", not " << getResult().getType();
  return success();
}

LogicalResult ConstructOp::verify() {
  auto record = dyn_cast<RecordType>(getResult().getType());
  if (!record)
    return emitOpError() << "expects a record result, got "
                         << getResult().getType();

  SmallVector<StringRef> names = getRecordFieldNames(record);
  ArrayRef<Type> types = record.getFieldTypes();
  ArrayRef<Attribute> fields = getFields().getValue();

  if (fields.size() != getValues().size())
    return emitOpError() << "constructs " << getValues().size()
                         << " values into " << fields.size() << " fields";
  if (fields.size() != names.size())
    return emitOpError() << "names " << fields.size()
                         << " fields but the record has " << names.size();

  // Field order follows the source (keyword arguments, dict literals); the
  // record type fixes the schema, so matching by name keeps both frontends
  // from having to reorder values to please the verifier.
  llvm::SmallDenseSet<StringRef> seen;
  for (auto [index, field] : llvm::enumerate(fields)) {
    auto name = dyn_cast<StringAttr>(field);
    if (!name)
      return emitOpError() << "field names must be strings";
    auto position = llvm::find(names, name.getValue());
    if (position == names.end())
      return emitOpError() << "names field \"" << name.getValue()
                           << "\" that " << record << " does not have";
    if (!seen.insert(name.getValue()).second)
      return emitOpError() << "sets field \"" << name.getValue()
                           << "\" twice";
    size_t slot = position - names.begin();
    if (types[slot] != getValues()[index].getType())
      return emitOpError() << "value for \"" << name.getValue() << "\" has type "
                           << getValues()[index].getType() << ", expected "
                           << types[slot];
  }
  return success();
}

LogicalResult LenOp::verify() {
  Type type = getValue().getType();
  if (!isa<SeqType, SetType, MapType, StringType, BytesType>(type))
    return emitOpError() << "expects a sequence, set, map, string or bytes, got "
                         << type;
  return success();
}

LogicalResult IndexOp::verify() {
  Type container = getContainer().getType();
  if (auto sequence = dyn_cast<SeqType>(container)) {
    if (!isa<IntType>(getIndex().getType()))
      return emitOpError() << "indexes a sequence with "
                           << getIndex().getType() << ", expected !vv.int";
    if (sequence.getElementType() != getResult().getType())
      return emitOpError() << "sequence holds " << sequence.getElementType()
                           << ", not " << getResult().getType();
    return success();
  }
  if (auto map = dyn_cast<MapType>(container)) {
    if (map.getKeyType() != getIndex().getType())
      return emitOpError() << "indexes a map keyed by " << map.getKeyType()
                           << " with " << getIndex().getType();
    if (map.getValueType() != getResult().getType())
      return emitOpError() << "map holds " << map.getValueType() << ", not "
                           << getResult().getType();
    return success();
  }
  return emitOpError() << "expects a sequence or map, got " << container;
}

LogicalResult RangeOp::verify() {
  auto sequence = dyn_cast<SeqType>(getResult().getType());
  if (!sequence || !isa<IntType>(sequence.getElementType()))
    return emitOpError() << "produces " << getResult().getType()
                         << ", expected !vv.seq<!vv.int>";
  return success();
}

ParseResult QuantifyOp::parse(OpAsmParser &parser, OperationState &result) {
  OpAsmParser::UnresolvedOperand sequence;
  Type sequenceType;
  if (parser.parseOperand(sequence) ||
      parser.parseOptionalAttrDict(result.attributes) ||
      parser.parseColonType(sequenceType))
    return failure();
  if (parser.resolveOperand(sequence, sequenceType, result.operands))
    return failure();

  Type elementType;
  if (auto seq = dyn_cast<SeqType>(sequenceType))
    elementType = seq.getElementType();
  else if (auto set = dyn_cast<SetType>(sequenceType))
    elementType = set.getElementType();
  else
    return parser.emitError(parser.getCurrentLocation())
           << "expects a sequence or set to quantify over, got " << sequenceType;

  if (parser.parseArrow())
    return failure();
  Type resultType;
  if (parser.parseType(resultType))
    return failure();
  if (!isa<IntegerType>(resultType))
    return parser.emitError(parser.getCurrentLocation())
           << "expects a boolean result, got " << resultType;
  result.addTypes(resultType);

  OpAsmParser::Argument element;
  element.type = elementType;
  Region *body = result.addRegion();
  if (parser.parseRegion(*body, element))
    return failure();
  return success();
}

void QuantifyOp::print(OpAsmPrinter &printer) {
  printer << ' ' << getSequence();
  printer.printOptionalAttrDict(getOperation()->getAttrs());
  printer << " : " << getSequence().getType() << " -> i1 ";
  printer.printRegion(getBody(), /*printEntryBlockArgs=*/true);
}

LogicalResult QuantifyOp::verify() {
  if (getKind() != "all" && getKind() != "any")
    return emitOpError() << "expects kind \"all\" or \"any\", got \""
                         << getKind() << "\"";
  if (!isa<SeqType, SetType>(getSequence().getType()))
    return emitOpError() << "quantifies over " << getSequence().getType()
                         << ", expected a sequence or set";
  Block &entry = getBody().front();
  if (entry.getNumArguments() != 1)
    return emitOpError() << "expects one bound variable, got "
                         << entry.getNumArguments();
  auto yield = dyn_cast<YieldOp>(entry.getTerminator());
  if (!yield || yield.getValues().size() != 1 ||
      !isa<IntegerType>(yield.getValues().front().getType()))
    return emitOpError() << "expects the body to yield one boolean";
  return success();
}

//===----------------------------------------------------------------------===//
// Strings
//===----------------------------------------------------------------------===//

LogicalResult StringConcatOp::verify() {
  if (!isa<StringType>(getLhs().getType()) ||
      !isa<StringType>(getRhs().getType()))
    return emitOpError() << "concatenates " << getLhs().getType() << " and "
                         << getRhs().getType() << ", expected two strings";
  if (!isa<StringType>(getResult().getType()))
    return emitOpError() << "produces " << getResult().getType()
                         << ", expected a string";
  return success();
}

LogicalResult StringOfIntOp::verify() {
  if (!isa<StringType>(getResult().getType()))
    return emitOpError() << "produces " << getResult().getType()
                         << ", expected a string";
  return success();
}

//===----------------------------------------------------------------------===//
// Sequence construction and folds
//===----------------------------------------------------------------------===//

LogicalResult SeqEmptyOp::verify() {
  if (!isa<SeqType>(getResult().getType()))
    return emitOpError() << "produces " << getResult().getType()
                         << ", expected a sequence";
  return success();
}

LogicalResult SeqAppendOp::verify() {
  auto sequence = dyn_cast<SeqType>(getSequence().getType());
  if (!sequence)
    return emitOpError() << "appends to " << getSequence().getType()
                         << ", expected a sequence";
  if (sequence.getElementType() != getElement().getType())
    return emitOpError() << "sequence holds " << sequence.getElementType()
                         << ", cannot append " << getElement().getType();
  return success();
}

ParseResult FoldOp::parse(OpAsmParser &parser, OperationState &result) {
  OpAsmParser::UnresolvedOperand sequence, init;
  Type sequenceType, accumulatorType, resultType;
  if (parser.parseOperand(sequence) || parser.parseComma() ||
      parser.parseOperand(init) ||
      parser.parseOptionalAttrDict(result.attributes) ||
      parser.parseColonType(sequenceType) || parser.parseComma() ||
      parser.parseType(accumulatorType) || parser.parseArrow() ||
      parser.parseType(resultType))
    return failure();
  if (parser.resolveOperand(sequence, sequenceType, result.operands) ||
      parser.resolveOperand(init, accumulatorType, result.operands))
    return failure();

  auto seq = dyn_cast<SeqType>(sequenceType);
  if (!seq)
    return parser.emitError(parser.getCurrentLocation())
           << "expects a sequence to fold over, got " << sequenceType;
  result.addTypes(resultType);

  OpAsmParser::Argument element, accumulator;
  element.type = seq.getElementType();
  accumulator.type = accumulatorType;
  Region *body = result.addRegion();
  if (parser.parseRegion(*body, {element, accumulator}))
    return failure();
  return success();
}

void FoldOp::print(OpAsmPrinter &printer) {
  printer << ' ' << getSequence() << ", " << getInit();
  printer.printOptionalAttrDict(getOperation()->getAttrs());
  printer << " : " << getSequence().getType() << ", " << getInit().getType()
          << " -> " << getResult().getType() << ' ';
  printer.printRegion(getBody(), /*printEntryBlockArgs=*/true);
}

LogicalResult FoldOp::verify() {
  auto sequence = dyn_cast<SeqType>(getSequence().getType());
  if (!sequence)
    return emitOpError() << "folds over " << getSequence().getType()
                         << ", expected a sequence";
  Type accumulator = getInit().getType();
  if (getResult().getType() != accumulator)
    return emitOpError() << "starts from " << accumulator << " but produces "
                         << getResult().getType();

  Block &entry = getBody().front();
  if (entry.getNumArguments() != 2)
    return emitOpError()
           << "expects the body to bind the element and the accumulator, got "
           << entry.getNumArguments() << " block arguments";
  if (entry.getArgument(0).getType() != sequence.getElementType())
    return emitOpError() << "binds the element as "
                         << entry.getArgument(0).getType()
                         << " but the sequence holds "
                         << sequence.getElementType();
  if (entry.getArgument(1).getType() != accumulator)
    return emitOpError() << "binds the accumulator as "
                         << entry.getArgument(1).getType()
                         << " but it starts from " << accumulator;

  auto yield = dyn_cast<YieldOp>(entry.getTerminator());
  if (!yield || yield.getValues().size() != 1 ||
      yield.getValues().front().getType() != accumulator)
    return emitOpError() << "expects the body to yield the next accumulator of "
                         << "type " << accumulator;
  return success();
}

//===----------------------------------------------------------------------===//
// AnyOp
//===----------------------------------------------------------------------===//

ParseResult AnyOp::parse(OpAsmParser &parser, OperationState &result) {
  OpAsmParser::UnresolvedOperand sequence;
  Type sequenceType;
  if (parser.parseOperand(sequence) ||
      parser.parseOptionalAttrDict(result.attributes) ||
      parser.parseColonType(sequenceType))
    return failure();
  if (parser.resolveOperand(sequence, sequenceType, result.operands))
    return failure();

  auto seq = dyn_cast<SeqType>(sequenceType);
  if (!seq)
    return parser.emitError(parser.getCurrentLocation())
           << "expects a sequence to search, got " << sequenceType;
  result.addTypes(parser.getBuilder().getI1Type());

  OpAsmParser::Argument element;
  element.type = seq.getElementType();
  Region *body = result.addRegion();
  if (parser.parseRegion(*body, {element}))
    return failure();
  return success();
}

void AnyOp::print(OpAsmPrinter &printer) {
  printer << ' ' << getSequence();
  printer.printOptionalAttrDict(getOperation()->getAttrs());
  printer << " : " << getSequence().getType() << ' ';
  printer.printRegion(getBody(), /*printEntryBlockArgs=*/true);
}

LogicalResult AnyOp::verify() {
  auto sequence = dyn_cast<SeqType>(getSequence().getType());
  if (!sequence)
    return emitOpError() << "searches " << getSequence().getType()
                         << ", expected a sequence";

  Block &entry = getBody().front();
  if (entry.getNumArguments() != 1)
    return emitOpError()
           << "expects the body to bind only the element, got "
           << entry.getNumArguments() << " block arguments";
  if (entry.getArgument(0).getType() != sequence.getElementType())
    return emitOpError() << "binds the element as "
                         << entry.getArgument(0).getType()
                         << " but the sequence holds "
                         << sequence.getElementType();

  auto yield = dyn_cast<YieldOp>(entry.getTerminator());
  if (!yield || yield.getValues().size() != 1 ||
      !yield.getValues().front().getType().isInteger(1))
    return emitOpError() << "expects the body to yield one i1 saying whether "
                            "the element satisfies the predicate";
  return success();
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

//===----------------------------------------------------------------------===//
// Models
//===----------------------------------------------------------------------===//

LogicalResult GuardOp::verify() {
  StringRef kind = getKind();
  if (kind != "entry" && kind != "exit")
    return emitOpError() << "expects kind \"entry\" or \"exit\", got \"" << kind
                         << "\"";
  StringRef failure = getFailure();
  // Only a guard that refuses to continue can carry a clause.  Anything else
  // is recorded as a gap by the analysis, never silently accepted here.
  if (failure != "raise" && failure != "reject" && failure != "abort" &&
      failure != "log")
    return emitOpError() << "expects failure \"raise\", \"reject\", "
                            "\"abort\" or \"log\", got \""
                         << failure << "\"";
  return success();
}

LogicalResult OperationOp::verify() {
  StringRef kind = getKind();
  if (kind != "operation" && kind != "environment")
    return emitOpError() << "expects kind \"operation\" or \"environment\", got "
                         << "\"" << kind << "\"";
  return success();
}

LogicalResult ModelOp::verify() {
  if (!getStateType())
    return emitOpError() << "requires a state type";
  unsigned inits = 0;
  for (Operation &nested : getBody().front().without_terminator()) {
    if (isa<InitOp>(nested))
      ++inits;
    if (!isa<InitOp, OperationOp, EnvActionOp, InvariantOp, TemporalOp>(nested))
      return emitOpError() << "contains " << nested.getName()
                           << ", which is not part of a model";
  }
  if (inits != 1)
    return emitOpError() << "expects exactly one init block, found " << inits;

  // A declared range is part of the model, so it is checked here rather than
  // discovered by a backend: an unknown field or a malformed pair would
  // otherwise silently widen or narrow what the checker explores.
  if (auto bounds = getOperation()->getAttr("bounds")) {
    auto dictionary = dyn_cast<DictionaryAttr>(bounds);
    if (!dictionary)
      return emitOpError() << "expects `bounds` to be a dictionary of field "
                              "names to [lower, upper]";
    auto record = dyn_cast<RecordType>(getStateType());
    if (!record)
      return emitOpError() << "declares `bounds` but its state is "
                           << getStateType() << ", not a record";
    llvm::SmallVector<StringRef> names = getRecordFieldNames(record);
    for (NamedAttribute entry : dictionary.getValue()) {
      if (llvm::find(names, entry.getName().getValue()) == names.end())
        return emitOpError() << "declares a range for \""
                             << entry.getName().getValue()
                             << "\", which is not a field of the state";
      auto range = dyn_cast<DenseI64ArrayAttr>(entry.getValue());
      if (!range || range.size() != 2)
        return emitOpError() << "expects the range of \""
                             << entry.getName().getValue()
                             << "\" to be [lower, upper]";
      if (range[0] > range[1])
        return emitOpError() << "declares \""
                             << entry.getName().getValue() << "\" as ["
                             << range[0] << ", " << range[1]
                             << "], which is empty";
    }
  }
  return success();
}

LogicalResult InitOp::verify() {
  auto model = (*this)->getParentOfType<ModelOp>();
  if (!model)
    return emitOpError() << "must be nested in a vv.model";
  auto yield = dyn_cast<YieldOp>(getBody().front().getTerminator());
  if (!yield || yield.getValues().size() != 1)
    return emitOpError() << "expects one yielded state";
  if (yield.getValues().front().getType() != model.getStateType())
    return emitOpError() << "yields " << yield.getValues().front().getType()
                         << " but the model state is " << model.getStateType();
  return success();
}

LogicalResult InvariantOp::verify() {
  auto model = (*this)->getParentOfType<ModelOp>();
  if (!model)
    return emitOpError() << "must be nested in a vv.model";
  Block &entry = getBody().front();
  if (entry.getNumArguments() != 1 ||
      entry.getArgument(0).getType() != model.getStateType())
    return emitOpError() << "expects one state argument of type "
                         << model.getStateType();
  auto yield = dyn_cast<YieldOp>(entry.getTerminator());
  if (!yield || yield.getValues().size() != 1 ||
      !isa<IntegerType>(yield.getValues().front().getType()))
    return emitOpError() << "expects a boolean predicate";
  return success();
}

LogicalResult TemporalOp::verify() {
  auto model = (*this)->getParentOfType<ModelOp>();
  if (!model)
    return emitOpError() << "must be nested in a vv.model";
  StringRef kind = getKind();
  if (kind != "always" && kind != "eventually" && kind != "leads_to")
    return emitOpError() << "expects kind \"always\", \"eventually\" or "
                            "\"leads_to\", got \""
                         << kind << "\"";
  Block &entry = getBody().front();
  if (entry.getNumArguments() != 1 ||
      entry.getArgument(0).getType() != model.getStateType())
    return emitOpError() << "expects one state argument of type "
                         << model.getStateType();
  auto yield = dyn_cast<YieldOp>(entry.getTerminator());
  if (!yield)
    return emitOpError() << "expects a yield terminator";
  size_t expected = kind == "leads_to" ? 2 : 1;
  if (yield.getValues().size() != expected)
    return emitOpError() << "expects " << expected << " yielded predicates, got "
                         << yield.getValues().size();
  for (Value predicate : yield.getValues())
    if (!isa<IntegerType>(predicate.getType()))
      return emitOpError() << "expects boolean predicates, got "
                           << predicate.getType();
  return success();
}

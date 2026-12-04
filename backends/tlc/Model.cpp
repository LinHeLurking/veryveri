//===- Model.cpp - finite-state model extracted from the shared IR -------===//

#include "Model.h"

#include "core/ir/VeryVeriDialect.h"
#include "core/ir/VeryVeriOps.h"
#include "core/ir/VeryVeriTypes.h"

#include "llvm/ADT/DenseMap.h"
#include "llvm/ADT/SmallVector.h"
#include "llvm/ADT/StringExtras.h"
#include "llvm/Support/raw_ostream.h"

#include "mlir/Dialect/Arith/IR/Arith.h"
#include "mlir/Dialect/Func/IR/FuncOps.h"
#include "mlir/Dialect/SCF/IR/SCF.h"
#include "mlir/IR/BuiltinOps.h"
#include "mlir/IR/BuiltinTypes.h"

using namespace mlir;
using namespace veryveri::vv;

namespace veryveri::tlc {
namespace {

//===----------------------------------------------------------------------===//
// Expression construction
//===----------------------------------------------------------------------===//

ExprPtr makeExpr(Expr::Kind kind) {
  auto expr = std::make_shared<Expr>();
  expr->kind = kind;
  return expr;
}

void locationOf(Location location, std::string &file, unsigned &line,
                unsigned &column) {
  if (auto fileLoc = dyn_cast<FileLineColLoc>(location)) {
    file = fileLoc.getFilename().str();
    line = fileLoc.getLine();
    column = fileLoc.getColumn();
    return;
  }
  if (auto fused = dyn_cast<FusedLoc>(location))
    for (Location nested : fused.getLocations()) {
      locationOf(nested, file, line, column);
      if (!file.empty())
        return;
    }
}

/// A value of the interpreted program: a symbolic expression plus the MLIR type
/// that decides how it is rendered in TLA+.
struct Sym {
  ExprPtr expr;
  Type type;
};

bool stateFields(Type stateType, std::vector<StateField> &fields,
                 std::string &error) {
  auto record = dyn_cast<RecordType>(stateType);
  if (!record) {
    error = "the model state type is not a !vv.record";
    return false;
  }
  SmallVector<StringRef> names = getRecordFieldNames(record);
  ArrayRef<Type> types = record.getFieldTypes();
  if (names.size() != types.size()) {
    error = "the record schema has mismatched field names and types";
    return false;
  }
  for (auto [index, name] : llvm::enumerate(names))
    fields.push_back({name.str(), types[index]});
  return true;
}

/// Projects one field out of a symbolic record value.  Returns null when the
/// value is not a record the interpreter can project.
ExprPtr projectField(const ExprPtr &record, StringRef name) {
  if (!record)
    return nullptr;
  switch (record->kind) {
  case Expr::Kind::Record:
    for (const auto &field : record->fields)
      if (field.first == name)
        return field.second;
    return nullptr;
  case Expr::Kind::RecordVar:
    return Expr::field(name.str());
  case Expr::Kind::Ite: {
    ExprPtr thenValue = projectField(record->b, name);
    ExprPtr elseValue = projectField(record->c, name);
    if (!thenValue || !elseValue)
      return nullptr;
    return Expr::ite(record->a, thenValue, elseValue);
  }
  default:
    return nullptr;
  }
}

//===----------------------------------------------------------------------===//
// Symbolic interpreter for declared operations, init and predicates
//===----------------------------------------------------------------------===//

class Interpreter {
public:
  Interpreter(ModuleOp module, Type stateType, ModelSpec &model)
      : module(module), stateType(stateType), model(model) {}

  bool interpretOperation(const OperationDecl &decl, Transition &transition);
  bool interpretInit(InitOp init);
  bool interpretPredicate(Operation *owner, Block &block, std::string where,
                          ExprPtr &predicate);
  bool interpretTemporal(TemporalOp temporal, TemporalDecl &decl);

private:
  /// One interpreter frame: values in scope plus the require/assume conditions
  /// collected so far.  A condition collected at the top level becomes part of
  /// the operation's guard.
  struct Frame {
    DenseMap<Value, Sym> values;
    std::vector<ExprPtr> guards;
    std::vector<Sym> returned;
    std::vector<Sym> yielded;
    /// Set when a require or assume appeared below an `scf.if`: a conditional
    /// precondition is not a state predicate, so the transition is a gap.
    bool conditionalGuard = false;
  };

  bool gap(Operation *op, StringRef where, std::string what);
  bool evalRegion(Region &region, Frame &frame, StringRef where,
                  unsigned depth);
  bool evalBlock(Block &block, Frame &frame, StringRef where, unsigned depth);
  bool evalOp(Operation &op, Frame &frame, StringRef where, unsigned depth);
  bool evalIf(scf::IfOp ifOp, Frame &frame, StringRef where, unsigned depth);
  bool callFunction(StringRef callee, ArrayRef<Sym> arguments, Frame &caller,
                    SmallVectorImpl<Sym> &results, StringRef where,
                    unsigned depth);
  std::optional<Sym> value(const Frame &frame, Value operand);

  ModuleOp module;
  Type stateType;
  ModelSpec &model;
};

bool Interpreter::gap(Operation *op, StringRef where, std::string what) {
  Gap gap;
  gap.where = where.str();
  gap.what = std::move(what);
  locationOf(op->getLoc(), gap.file, gap.line, gap.column);
  model.gaps.push_back(std::move(gap));
  return false;
}

std::optional<Sym> Interpreter::value(const Frame &frame, Value operand) {
  auto it = frame.values.find(operand);
  if (it == frame.values.end())
    return std::nullopt;
  return it->second;
}

bool Interpreter::interpretOperation(const OperationDecl &decl,
                                     Transition &transition) {
  transition.operation = decl.name;
  transition.environment = decl.kind == "environment";
  const std::string where = "operation @" + decl.name;

  func::FuncOp callee;
  module.walk([&](func::FuncOp function) {
    if (function.getSymName() == decl.callee && !callee)
      callee = function;
  });
  if (!callee) {
    Gap gap;
    gap.where = where;
    gap.what = "the declared source function @" + decl.callee +
               " is not in this module, so this step has no modelled "
               "transition";
    gap.file = decl.file;
    gap.line = decl.line;
    gap.column = decl.column;
    model.gaps.push_back(std::move(gap));
    return false;
  }
  if (callee.isExternal() || callee.getBody().empty())
    return gap(callee, where,
               "the module declares @" + decl.callee +
                   " but carries no body for it, so the effect of this step on "
                   "the model state is not modelled");
  if (!llvm::hasSingleElement(callee.getBody()))
    return gap(callee, where,
               "the source function has more than one block; the straight-line "
               "subset is one block with `scf.if` branches");
  Block &entry = callee.getBody().front();
  if (entry.getNumArguments() != 1) {
    return gap(callee, where,
               "the source function takes exactly one state parameter in the "
               "modelled subset, this one takes " +
                   std::to_string(entry.getNumArguments()));
  }
  if (entry.getArgument(0).getType() != stateType)
    return gap(callee, where,
               "the source function parameter is not the model state type");

  Frame frame;
  frame.values.try_emplace(entry.getArgument(0),
                           Sym{Expr::recordVar(), stateType});
  if (!evalBlock(entry, frame, where, 0))
    return false;
  if (frame.conditionalGuard)
    return gap(callee, where,
               "a precondition inside a conditional branch is not a state "
               "predicate, so the enabled condition of this step is not "
               "modelled");

  if (frame.returned.empty()) {
    transition.stuttering = true;
  } else if (dyn_cast<RecordType>(frame.returned.front().type)) {
    transition.successor = frame.returned.front().expr;
  } else {
    // A step that returns something other than the state observes the state
    // without changing it: this is what a read-only operation is in a
    // functional state model.
    transition.stuttering = true;
  }

  if (!frame.guards.empty()) {
    ExprPtr guard = frame.guards.front();
    for (size_t index = 1; index < frame.guards.size(); ++index)
      guard = Expr::binary("/\\", guard, frame.guards[index]);
    transition.guard = guard;
  }
  return true;
}

bool Interpreter::interpretInit(InitOp init) {
  const std::string where = "init";
  Frame frame;
  if (!evalRegion(init.getBody(), frame, where, 0))
    return false;
  if (frame.conditionalGuard)
    return gap(init, where,
               "the initial state depends on a conditional precondition");
  if (frame.yielded.size() != 1)
    return gap(init, where,
               "the initial state does not yield exactly one state value");
  ExprPtr state = frame.yielded.front().expr;
  for (const StateField &field : model.state) {
    ExprPtr value = projectField(state, field.name);
    if (!value)
      return gap(init, where, "the initial value of field \"" + field.name +
                                  "\" is not modelled");
    std::optional<ExprPtr> folded = foldConstant(value);
    if (!folded)
      return gap(init, where, "the initial value of field \"" + field.name +
                                  "\" is not a constant");
    model.initial.emplace_back(field.name, *folded);
  }
  return true;
}

bool Interpreter::interpretPredicate(Operation *owner, Block &block,
                                     std::string where, ExprPtr &predicate) {
  if (block.getNumArguments() != 1)
    return gap(owner, where, "the predicate does not take one state argument");
  Frame frame;
  frame.values.try_emplace(block.getArgument(0),
                           Sym{Expr::recordVar(), stateType});
  if (!evalBlock(block, frame, where, 0))
    return false;
  if (frame.conditionalGuard)
    return gap(owner, where,
               "the predicate contains a conditional precondition");
  if (frame.yielded.size() != 1)
    return gap(owner, where, "the predicate does not yield exactly one value");
  predicate = frame.yielded.front().expr;
  if (!predicate)
    return gap(owner, where, "the predicate is not modelled");
  return true;
}

bool Interpreter::interpretTemporal(TemporalOp temporal, TemporalDecl &decl) {
  const std::string where = "temporal " + decl.name;
  Block &block = temporal.getBody().front();
  if (block.getNumArguments() != 1)
    return gap(temporal, where,
               "the temporal goal does not take one state argument");
  Frame frame;
  frame.values.try_emplace(block.getArgument(0),
                           Sym{Expr::recordVar(), stateType});
  if (!evalBlock(block, frame, where, 0))
    return false;
  if (frame.conditionalGuard)
    return gap(temporal, where,
               "the temporal goal contains a conditional precondition");
  if (decl.kind == "leads_to") {
    if (frame.yielded.size() != 2)
      return gap(temporal, where,
                 "a leads_to goal yields a source and a target predicate");
    decl.from = frame.yielded[0].expr;
    decl.to = frame.yielded[1].expr;
    return decl.from && decl.to;
  }
  if (frame.yielded.size() != 1)
    return gap(temporal, where, "the temporal goal does not yield one value");
  decl.from = frame.yielded.front().expr;
  return decl.from != nullptr;
}

bool Interpreter::evalRegion(Region &region, Frame &frame, StringRef where,
                             unsigned depth) {
  if (!llvm::hasSingleElement(region))
    return gap(region.getParentOp(), where,
               "a region with more than one block is not modelled");
  return evalBlock(region.front(), frame, where, depth);
}

bool Interpreter::evalBlock(Block &block, Frame &frame, StringRef where,
                            unsigned depth) {
  for (Operation &op : block) {
    if (isa<func::ReturnOp>(op)) {
      for (Value operand : op.getOperands()) {
        std::optional<Sym> sym = value(frame, operand);
        if (!sym)
          return gap(&op, where, "the returned value is not modelled");
        frame.returned.push_back(*sym);
      }
      return true;
    }
    if (isa<YieldOp>(op) || isa<scf::YieldOp>(op)) {
      for (Value operand : op.getOperands()) {
        std::optional<Sym> sym = value(frame, operand);
        if (!sym)
          return gap(&op, where, "the yielded value is not modelled");
        frame.yielded.push_back(*sym);
      }
      return true;
    }
    if (!evalOp(op, frame, where, depth))
      return false;
  }
  return true;
}

bool Interpreter::evalOp(Operation &op, Frame &frame, StringRef where,
                         unsigned depth) {
  auto bind = [&](Value result, ExprPtr expr) {
    frame.values.insert_or_assign(result, Sym{std::move(expr),
                                              result.getType()});
    return true;
  };

  if (auto constant = dyn_cast<IntConstantOp>(&op)) {
    StringRef text = constant.getValue();
    int64_t parsed = 0;
    if (text.getAsInteger(10, parsed))
      return gap(&op, where,
                 "the integer literal \"" + text.str() +
                     "\" is not representable as a machine integer");
    return bind(constant.getResult(), Expr::integer(parsed));
  }
  if (auto constant = dyn_cast<StringConstantOp>(&op))
    return bind(constant.getResult(),
                Expr::string(constant.getValue().str()));
  if (auto constant = dyn_cast<arith::ConstantOp>(&op)) {
    if (auto integer = dyn_cast<IntegerAttr>(constant.getValue())) {
      if (integer.getType().isInteger(1))
        return bind(constant.getResult(),
                    Expr::boolean(integer.getInt() != 0));
      return bind(constant.getResult(), Expr::integer(integer.getInt()));
    }
    return gap(&op, where, "the arithmetic constant is not an integer");
  }
  if (auto field = dyn_cast<FieldOp>(&op)) {
    std::optional<Sym> record = value(frame, field.getRecord());
    if (!record)
      return gap(&op, where, "the field operand is not modelled");
    ExprPtr projected = projectField(record->expr, field.getField());
    if (!projected)
      return gap(&op, where, "field \"" + field.getField().str() +
                                 "\" of a non-record value is not modelled");
    return bind(field.getResult(), projected);
  }
  if (auto construct = dyn_cast<ConstructOp>(&op)) {
    std::vector<std::pair<std::string, ExprPtr>> fields;
    ArrayAttr names = construct.getFields();
    if (names.size() != construct.getValues().size())
      return gap(&op, where, "the record construction has mismatched fields");
    for (auto [index, name] : llvm::enumerate(names)) {
      auto text = dyn_cast<StringAttr>(name);
      std::optional<Sym> operand = value(frame, construct.getValues()[index]);
      if (!text || !operand)
        return gap(&op, where, "a constructed record field is not modelled");
      fields.emplace_back(text.getValue().str(), operand->expr);
    }
    return bind(construct.getResult(), Expr::record(std::move(fields)));
  }

  auto binary = [&](Value lhs, Value rhs, StringRef token) {
    std::optional<Sym> left = value(frame, lhs);
    std::optional<Sym> right = value(frame, rhs);
    if (!left || !right)
      return gap(&op, where, "an arithmetic operand is not modelled");
    return bind(op.getResult(0),
                Expr::binary(token.str(), left->expr, right->expr));
  };
  if (auto add = dyn_cast<AddOp>(&op))
    return binary(add.getLhs(), add.getRhs(), "+");
  if (auto sub = dyn_cast<SubOp>(&op))
    return binary(sub.getLhs(), sub.getRhs(), "-");
  if (auto mul = dyn_cast<MulOp>(&op))
    return binary(mul.getLhs(), mul.getRhs(), "*");
  if (auto div = dyn_cast<DivOp>(&op)) {
    std::optional<Sym> divisor = value(frame, div.getRhs());
    if (divisor && divisor->expr->kind == Expr::Kind::Int &&
        divisor->expr->intValue == 0)
      return gap(&op, where,
                 "the divisor is the literal zero, so this step has no "
                 "defined transition");
    return binary(div.getLhs(), div.getRhs(), "\\div");
  }
  if (auto rem = dyn_cast<RemOp>(&op)) {
    std::optional<Sym> divisor = value(frame, rem.getRhs());
    if (divisor && divisor->expr->kind == Expr::Kind::Int &&
        divisor->expr->intValue == 0)
      return gap(&op, where,
                 "the divisor is the literal zero, so this step has no "
                 "defined transition");
    return binary(rem.getLhs(), rem.getRhs(), "%");
  }
  if (auto compare = dyn_cast<CmpOp>(&op)) {
    std::optional<Sym> left = value(frame, compare.getLhs());
    std::optional<Sym> right = value(frame, compare.getRhs());
    if (!left || !right)
      return gap(&op, where, "a comparison operand is not modelled");
    static const llvm::StringMap<std::string> tokens = {
        {"eq", "="},   {"ne", "#"},   {"slt", "<"}, {"sle", "<="},
        {"sgt", ">"},  {"sge", ">="}, {"flt", "<"}, {"fle", "<="},
        {"fgt", ">"},  {"fge", ">="}};
    auto it = tokens.find(compare.getPredicate());
    if (it == tokens.end())
      return gap(&op, where, "the comparison predicate \"" +
                                 compare.getPredicate().str() +
                                 "\" is not modelled");
    return bind(compare.getResult(),
                Expr::compare(it->second, left->expr, right->expr));
  }
  if (auto snapshot = dyn_cast<SnapshotOp>(&op)) {
    std::optional<Sym> operand = value(frame, snapshot.getValue());
    if (!operand)
      return gap(&op, where, "the snapshot operand is not modelled");
    return bind(snapshot.getSnapshot(), operand->expr);
  }
  if (auto old = dyn_cast<OldOp>(&op)) {
    std::optional<Sym> operand = value(frame, old.getSnapshot());
    if (!operand)
      return gap(&op, where, "the snapshot operand is not modelled");
    return bind(old.getResult(), operand->expr);
  }
  if (auto require = dyn_cast<RequireOp>(&op)) {
    std::optional<Sym> condition = value(frame, require.getCondition());
    if (!condition)
      return gap(&op, where, "the precondition value is not modelled");
    frame.guards.push_back(condition->expr);
    return true;
  }
  if (auto assume = dyn_cast<AssumeOp>(&op)) {
    std::optional<Sym> condition = value(frame, assume.getCondition());
    if (!condition)
      return gap(&op, where, "the assumption value is not modelled");
    frame.guards.push_back(condition->expr);
    return true;
  }
  // Observation points do not change state: an `ensure` asserts a property of
  // the step and an `observe` marks an event.  Neither contributes to the
  // successor state, so both are transparent here.
  if (isa<EnsureOp>(op) || isa<ObserveOp>(op))
    return true;
  if (auto ifOp = dyn_cast<scf::IfOp>(&op))
    return evalIf(ifOp, frame, where, depth);
  if (isa<CallOp>(op) || isa<func::CallOp>(op)) {
    SmallVector<Sym> arguments;
    for (Value operand : op.getOperands()) {
      std::optional<Sym> sym = value(frame, operand);
      if (!sym)
        return gap(&op, where, "a call argument is not modelled");
      arguments.push_back(*sym);
    }
    StringRef calleeName;
    if (auto call = dyn_cast<CallOp>(&op))
      calleeName = call.getCallee();
    else
      calleeName = cast<func::CallOp>(&op).getCallee();
    SmallVector<Sym> results;
    if (!callFunction(calleeName, arguments, frame, results, where, depth))
      return false;
    if (results.size() != op.getNumResults())
      return gap(&op, where, "the call to @" + calleeName.str() +
                                 " returns a different number of values than "
                                 "the call expects");
    for (auto [index, result] : llvm::enumerate(op.getResults()))
      frame.values.insert_or_assign(result, results[index]);
    return true;
  }
  return gap(&op, where, "the operation " + op.getName().getStringRef().str() +
                             " is not modelled");
}

bool Interpreter::evalIf(scf::IfOp ifOp, Frame &frame, StringRef where,
                         unsigned depth) {
  std::optional<Sym> condition = value(frame, ifOp.getCondition());
  if (!condition)
    return gap(ifOp, where, "the branch condition is not modelled");

  // Both branches start from the same incoming environment.  A `require` below
  // a branch would turn the enabled condition into a path condition, which the
  // model cannot express, so it is recorded as a gap instead of being dropped.
  Frame thenFrame;
  thenFrame.values = frame.values;
  Frame elseFrame;
  elseFrame.values = frame.values;
  if (!evalRegion(ifOp.getThenRegion(), thenFrame, where, depth + 1))
    return false;
  if (!evalRegion(ifOp.getElseRegion(), elseFrame, where, depth + 1))
    return false;
  if (!thenFrame.guards.empty() || !elseFrame.guards.empty()) {
    frame.conditionalGuard = true;
    return gap(ifOp, where,
               "a precondition or assumption inside a conditional branch is "
               "not modelled");
  }

  if (ifOp.getNumResults() == 0)
    return true;
  if (thenFrame.yielded.size() != ifOp.getNumResults() ||
      elseFrame.yielded.size() != ifOp.getNumResults())
    return gap(ifOp, where,
               "the branches yield an unexpected number of values");
  for (auto [index, result] : llvm::enumerate(ifOp.getResults()))
    frame.values.insert_or_assign(
        result, Sym{Expr::ite(condition->expr, thenFrame.yielded[index].expr,
                              elseFrame.yielded[index].expr),
                    result.getType()});
  return true;
}

bool Interpreter::callFunction(StringRef callee, ArrayRef<Sym> arguments,
                               Frame &caller, SmallVectorImpl<Sym> &results,
                               StringRef where, unsigned depth) {
  if (depth >= 8)
    return gap(module.getOperation(), where,
               "the call chain to @" + callee.str() +
                   " exceeds the modelled inlining depth; recursion is not "
                   "modelled");
  func::FuncOp function;
  module.walk([&](func::FuncOp candidate) {
    if (candidate.getSymName() == callee && !function)
      function = candidate;
  });
  if (!function)
    return gap(module.getOperation(), where,
               "the call to @" + callee.str() +
                   " is outside the analysed slice, so its effect on the model "
                   "state is not modelled");
  if (function.isExternal() || function.getBody().empty())
    return gap(function, where,
               "the called function @" + callee.str() +
                   " has no body in this module, so its effect on the model "
                   "state is not modelled");
  if (!llvm::hasSingleElement(function.getBody()))
    return gap(function, where,
               "the called function @" + callee.str() +
                   " has more than one block, which is outside the modelled "
                   "subset");
  Block &entry = function.getBody().front();
  if (entry.getNumArguments() != arguments.size())
    return gap(function, where,
               "the call to @" + callee.str() + " passes " +
                   std::to_string(arguments.size()) +
                   " arguments to a function with " +
                   std::to_string(entry.getNumArguments()) + " parameters");
  Frame frame;
  for (auto [index, argument] : llvm::enumerate(arguments))
    frame.values.try_emplace(entry.getArgument(index), argument);
  if (!evalBlock(entry, frame, where, depth + 1))
    return false;
  if (frame.conditionalGuard) {
    caller.conditionalGuard = true;
    return gap(function, where,
               "a precondition inside @" + callee.str() +
                   " is conditional, so the enabled condition of the calling "
                   "step is not modelled");
  }
  for (ExprPtr &guard : frame.guards)
    caller.guards.push_back(guard);
  results.append(frame.returned.begin(), frame.returned.end());
  return true;
}

//===----------------------------------------------------------------------===//
// Constant folding
//===----------------------------------------------------------------------===//

} // namespace

bool isIntegerField(const StateField &field) {
  if (isa<veryveri::vv::IntType>(field.type))
    return true;
  if (auto integer = dyn_cast<IntegerType>(field.type))
    return integer.getWidth() > 1;
  return field.type.isIndex();
}

std::optional<ExprPtr> foldConstant(const ExprPtr &expr) {
  if (!expr)
    return std::nullopt;
  switch (expr->kind) {
  case Expr::Kind::Int:
  case Expr::Kind::Bool:
  case Expr::Kind::Str:
    return expr;
  case Expr::Kind::Ite: {
    std::optional<ExprPtr> condition = foldConstant(expr->a);
    if (!condition || (*condition)->kind != Expr::Kind::Bool)
      return std::nullopt;
    return foldConstant((*condition)->boolValue ? expr->b : expr->c);
  }
  case Expr::Kind::Bin: {
    std::optional<ExprPtr> left = foldConstant(expr->a);
    std::optional<ExprPtr> right = foldConstant(expr->b);
    if (!left || !right || (*left)->kind != Expr::Kind::Int ||
        (*right)->kind != Expr::Kind::Int)
      return std::nullopt;
    int64_t a = (*left)->intValue;
    int64_t b = (*right)->intValue;
    if (expr->text == "+")
      return Expr::integer(a + b);
    if (expr->text == "-")
      return Expr::integer(a - b);
    if (expr->text == "*")
      return Expr::integer(a * b);
    if (expr->text == "\\div") {
      if (b == 0)
        return std::nullopt;
      return Expr::integer(a / b);
    }
    if (expr->text == "%") {
      if (b == 0)
        return std::nullopt;
      return Expr::integer(a % b);
    }
    return std::nullopt;
  }
  case Expr::Kind::Cmp: {
    std::optional<ExprPtr> left = foldConstant(expr->a);
    std::optional<ExprPtr> right = foldConstant(expr->b);
    if (!left || !right)
      return std::nullopt;
    if ((*left)->kind == Expr::Kind::Int && (*right)->kind == Expr::Kind::Int) {
      int64_t a = (*left)->intValue;
      int64_t b = (*right)->intValue;
      if (expr->text == "=")
        return Expr::boolean(a == b);
      if (expr->text == "#")
        return Expr::boolean(a != b);
      if (expr->text == "<")
        return Expr::boolean(a < b);
      if (expr->text == "<=")
        return Expr::boolean(a <= b);
      if (expr->text == ">")
        return Expr::boolean(a > b);
      if (expr->text == ">=")
        return Expr::boolean(a >= b);
      return std::nullopt;
    }
    if ((*left)->kind == Expr::Kind::Bool &&
        (*right)->kind == Expr::Kind::Bool) {
      bool a = (*left)->boolValue;
      bool b = (*right)->boolValue;
      if (expr->text == "=")
        return Expr::boolean(a == b);
      if (expr->text == "#")
        return Expr::boolean(a != b);
    }
    return std::nullopt;
  }
  case Expr::Kind::Field:
  case Expr::Kind::Record:
  case Expr::Kind::RecordVar:
    return std::nullopt;
  }
  return std::nullopt;
}

//===----------------------------------------------------------------------===//
// Public helpers
//===----------------------------------------------------------------------===//

ExprPtr Expr::integer(int64_t value) {
  auto expr = makeExpr(Kind::Int);
  expr->intValue = value;
  return expr;
}

ExprPtr Expr::boolean(bool value) {
  auto expr = makeExpr(Kind::Bool);
  expr->boolValue = value;
  return expr;
}

ExprPtr Expr::string(std::string value) {
  auto expr = makeExpr(Kind::Str);
  expr->text = std::move(value);
  return expr;
}

ExprPtr Expr::field(std::string name) {
  auto expr = makeExpr(Kind::Field);
  expr->text = std::move(name);
  return expr;
}

ExprPtr Expr::binary(std::string op, ExprPtr lhs, ExprPtr rhs) {
  auto expr = makeExpr(Kind::Bin);
  expr->text = std::move(op);
  expr->a = std::move(lhs);
  expr->b = std::move(rhs);
  return expr;
}

ExprPtr Expr::compare(std::string op, ExprPtr lhs, ExprPtr rhs) {
  auto expr = makeExpr(Kind::Cmp);
  expr->text = std::move(op);
  expr->a = std::move(lhs);
  expr->b = std::move(rhs);
  return expr;
}

ExprPtr Expr::ite(ExprPtr condition, ExprPtr thenValue, ExprPtr elseValue) {
  auto expr = makeExpr(Kind::Ite);
  expr->a = std::move(condition);
  expr->b = std::move(thenValue);
  expr->c = std::move(elseValue);
  return expr;
}

ExprPtr Expr::record(std::vector<std::pair<std::string, ExprPtr>> fields) {
  auto expr = makeExpr(Kind::Record);
  expr->fields = std::move(fields);
  return expr;
}

ExprPtr Expr::recordVar() { return makeExpr(Kind::RecordVar); }

std::string Gap::describe() const {
  std::string text = where + ": " + what;
  if (!file.empty())
    text += " (" + file + ":" + std::to_string(line) + ":" +
            std::to_string(column) + ")";
  return text;
}

std::optional<std::string> emitScalar(const ExprPtr &expr) {
  if (!expr)
    return std::nullopt;
  switch (expr->kind) {
  case Expr::Kind::Int:
    return std::to_string(expr->intValue);
  case Expr::Kind::Bool:
    return expr->boolValue ? std::string("TRUE") : std::string("FALSE");
  case Expr::Kind::Str:
    return "\"" + expr->text + "\"";
  case Expr::Kind::Field:
    return expr->text;
  case Expr::Kind::Bin: {
    std::optional<std::string> left = emitScalar(expr->a);
    std::optional<std::string> right = emitScalar(expr->b);
    if (!left || !right)
      return std::nullopt;
    return "(" + *left + " " + expr->text + " " + *right + ")";
  }
  case Expr::Kind::Cmp: {
    std::optional<std::string> left = emitScalar(expr->a);
    std::optional<std::string> right = emitScalar(expr->b);
    if (!left || !right)
      return std::nullopt;
    return "(" + *left + " " + expr->text + " " + *right + ")";
  }
  case Expr::Kind::Ite: {
    std::optional<std::string> condition = emitScalar(expr->a);
    std::optional<std::string> thenValue = emitScalar(expr->b);
    std::optional<std::string> elseValue = emitScalar(expr->c);
    if (!condition || !thenValue || !elseValue)
      return std::nullopt;
    return "(IF " + *condition + " THEN " + *thenValue + " ELSE " + *elseValue +
           ")";
  }
  case Expr::Kind::Record:
  case Expr::Kind::RecordVar:
    return std::nullopt;
  }
  return std::nullopt;
}

//===----------------------------------------------------------------------===//
// Model extraction
//===----------------------------------------------------------------------===//

std::optional<ModelSpec> extractModel(ModuleOp module, StringRef modelName,
                                      std::string &error) {
  StringRef wanted = modelName;
  if (wanted.starts_with("@"))
    wanted = wanted.drop_front();

  ModelOp modelOp;
  module.walk([&](ModelOp candidate) {
    if (candidate.getSymName() == wanted && !modelOp)
      modelOp = candidate;
  });
  if (!modelOp) {
    error = "the module has no vv.model named @" + wanted.str();
    return std::nullopt;
  }

  ModelSpec spec;
  spec.symbol = wanted.str();
  locationOf(modelOp.getLoc(), spec.file, spec.line, spec.column);
  if (!stateFields(modelOp.getStateType(), spec.state, error))
    return std::nullopt;

  // The optional per-value domain the model declares.  A malformed entry is a
  // gap, never a silently ignored restriction.
  if (DictionaryAttr bounds = modelOp->getAttrOfType<DictionaryAttr>("bounds")) {
    for (NamedAttribute entry : bounds) {
      StringRef name = entry.getName().getValue();
      bool known = false;
      for (const StateField &field : spec.state)
        if (field.name == name)
          known = true;
      auto declared = dyn_cast<DenseI64ArrayAttr>(entry.getValue());
      if (!declared && !dyn_cast<ArrayAttr>(entry.getValue())) {
        Gap gap;
        gap.where = "model @" + spec.symbol;
        gap.what = "the declared range of \"" + name.str() +
                   "\" is not a pair of integers";
        locationOf(modelOp.getLoc(), gap.file, gap.line, gap.column);
        spec.gaps.push_back(std::move(gap));
        continue;
      }
      SmallVector<int64_t> values;
      if (auto dense = dyn_cast<DenseI64ArrayAttr>(entry.getValue()))
        values.assign(dense.asArrayRef().begin(), dense.asArrayRef().end());
      else
        for (Attribute value : cast<ArrayAttr>(entry.getValue()))
          if (auto integer = dyn_cast<IntegerAttr>(value))
            values.push_back(integer.getInt());
      if (!known || values.size() != 2) {
        Gap gap;
        gap.where = "model @" + spec.symbol;
        gap.what = known ? "the declared range of \"" + name.str() +
                               "\" is not a [lower, upper] pair"
                         : "the declared range names \"" + name.str() +
                               "\", which is not a state field";
        locationOf(modelOp.getLoc(), gap.file, gap.line, gap.column);
        spec.gaps.push_back(std::move(gap));
        continue;
      }
      spec.declaredRanges.push_back(
          {name.str(), values[0], values[1]});
    }
  }

  Interpreter interpreter(module, modelOp.getStateType(), spec);

  for (Operation &nested : modelOp.getBody().front().without_terminator()) {
    if (auto init = dyn_cast<InitOp>(&nested)) {
      if (!interpreter.interpretInit(init))
        return spec;
      continue;
    }
    if (auto operation = dyn_cast<OperationOp>(&nested)) {
      OperationDecl decl;
      decl.name = operation.getSymName().str();
      decl.callee = operation.getCallee().str();
      decl.kind = operation.getKind().str();
      locationOf(operation.getLoc(), decl.file, decl.line, decl.column);
      spec.operations.push_back(decl);
      continue;
    }
    if (auto action = dyn_cast<EnvActionOp>(&nested)) {
      EnvActionDecl decl;
      decl.name = action.getSymName().str();
      decl.effect = action.getEffect().str();
      locationOf(action.getLoc(), decl.file, decl.line, decl.column);
      spec.envActions.push_back(decl);
      continue;
    }
    if (auto invariant = dyn_cast<InvariantOp>(&nested)) {
      InvariantDecl decl;
      decl.name = invariant.getName().str();
      if (auto on = invariant.getOn())
        decl.on = on->str();
      if (!interpreter.interpretPredicate(
              invariant, invariant.getBody().front(),
              "invariant " + decl.name, decl.predicate))
        return spec;
      spec.invariants.push_back(decl);
      continue;
    }
    if (auto temporal = dyn_cast<TemporalOp>(&nested)) {
      TemporalDecl decl;
      decl.name = temporal.getName().str();
      decl.kind = temporal.getKind().str();
      if (!interpreter.interpretTemporal(temporal, decl))
        return spec;
      spec.temporal.push_back(decl);
      continue;
    }
  }

  if (spec.initial.empty() && spec.gaps.empty()) {
    Gap gap;
    gap.where = "model @" + spec.symbol;
    gap.what = "the model has no initial state value";
    locationOf(modelOp.getLoc(), gap.file, gap.line, gap.column);
    spec.gaps.push_back(std::move(gap));
    return spec;
  }

  for (const OperationDecl &decl : spec.operations) {
    Transition transition;
    if (!interpreter.interpretOperation(decl, transition))
      return spec;
    spec.transitions.push_back(std::move(transition));
  }

  return spec;
}

} // namespace veryveri::tlc

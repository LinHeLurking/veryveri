#include "Lower.h"

#include "clang/AST/Expr.h"
#include "clang/AST/ExprCXX.h"
#include "clang/AST/RecursiveASTVisitor.h"
#include "clang/AST/Stmt.h"
#include "clang/Lex/Lexer.h"
#include "clang/Basic/SourceManager.h"

#include "llvm/ADT/DenseSet.h"
#include "llvm/ADT/STLExtras.h"
#include "llvm/ADT/SmallVector.h"

#include <algorithm>

using namespace clang;
using namespace veryveri_cc;

namespace {

/// One SSA value and the shared-IR type it carries.  An invalid value is "no
/// value" (a `void` expression or a `return`): it is never referenced.
struct Value {
  std::string ssa;
  VVType type;
  /// Set when the value was captured by `V_SNAPSHOT`: reading it emits
  /// `vv.old` at the use site, which is where the design observes `old(...)`.
  std::string snapshot;

  bool valid() const { return !ssa.empty(); }
};

std::string joinSSA(const std::vector<Value> &values) {
  std::string text;
  for (size_t index = 0; index < values.size(); ++index) {
    if (index != 0)
      text += ", ";
    text += values[index].ssa;
  }
  return text;
}

std::string joinTypes(const std::vector<Value> &values) {
  std::string text = "(";
  for (size_t index = 0; index < values.size(); ++index) {
    if (index != 0)
      text += ", ";
    text += values[index].type.text;
  }
  text += ")";
  return text;
}

std::string joinStrings(const std::vector<std::string> &values) {
  std::string text;
  for (size_t index = 0; index < values.size(); ++index) {
    if (index != 0)
      text += ", ";
    text += values[index];
  }
  return text;
}

/// Collects the local variables a statement may assign, so a construct the
/// frontend does not model can rebind them to a `vv.unsupported` result instead
/// of leaving a stale value in the environment.
class AssignCollector : public RecursiveASTVisitor<AssignCollector> {
public:
  std::vector<const VarDecl *> assigned;
  llvm::DenseSet<const VarDecl *> declared;

  bool VisitBinaryOperator(BinaryOperator *expression) {
    if (expression->isAssignmentOp())
      note(expression->getLHS());
    return true;
  }

  bool VisitUnaryOperator(UnaryOperator *expression) {
    if (expression->isIncrementDecrementOp())
      note(expression->getSubExpr());
    return true;
  }

  bool VisitDeclStmt(DeclStmt *statement) {
    for (Decl *declaration : statement->decls())
      if (const auto *variable = dyn_cast<VarDecl>(declaration))
        if (variable->isLocalVarDecl())
          declared.insert(variable);
    return true;
  }

private:
  void note(Expr *expression) {
    while (expression) {
      if (auto *parens = dyn_cast<ParenExpr>(expression)) {
        expression = parens->getSubExpr();
        continue;
      }
      if (auto *cleanups = dyn_cast<ExprWithCleanups>(expression)) {
        expression = cleanups->getSubExpr();
        continue;
      }
      break;
    }
    if (auto *reference = dyn_cast_or_null<DeclRefExpr>(expression)) {
      if (const auto *variable = dyn_cast<VarDecl>(reference->getDecl()))
        if (!llvm::is_contained(assigned, variable))
          assigned.push_back(variable);
      return;
    }
    if (auto *member = dyn_cast_or_null<MemberExpr>(expression)) {
      note(member->getBase());
      return;
    }
  }
};

/// Decides whether a range-based `for` body is a fold: no early exit, no nested
/// loop, and no effect other than assigning the one carried variable.
class FoldShape : public RecursiveASTVisitor<FoldShape> {
public:
  bool ok = true;
  std::string why;

  bool reject(const char *reason) {
    ok = false;
    why = reason;
    return false;
  }
  bool VisitBreakStmt(BreakStmt *) { return reject("the body has a `break`"); }
  bool VisitContinueStmt(ContinueStmt *) { return reject("the body has a `continue`"); }
  bool VisitReturnStmt(ReturnStmt *) {
    return reject("the body can return early and is not a search loop (the exit `if` must be the only statement, without an `else`)");
  }
  bool VisitGotoStmt(GotoStmt *) { return reject("the body has a `goto`"); }
  bool VisitCXXThrowExpr(CXXThrowExpr *) { return reject("the body can throw"); }
  bool VisitSwitchStmt(SwitchStmt *) { return reject("the body has a `switch`"); }
  bool VisitForStmt(ForStmt *) { return reject("the body has a nested loop"); }
  bool VisitWhileStmt(WhileStmt *) { return reject("the body has a nested loop"); }
  bool VisitDoStmt(DoStmt *) { return reject("the body has a nested loop"); }
  bool VisitCXXForRangeStmt(CXXForRangeStmt *) { return reject("the body has a nested loop"); }
  bool VisitCXXTryStmt(CXXTryStmt *) { return reject("the body has a `try`"); }
  bool VisitLambdaExpr(LambdaExpr *) { return reject("the body has a lambda"); }
  bool VisitCXXNewExpr(CXXNewExpr *) { return reject("the body allocates"); }
  bool VisitCXXDeleteExpr(CXXDeleteExpr *) { return reject("the body deallocates"); }
  bool VisitIfStmt(IfStmt *branch) {
    if (branch->getInit() || branch->getConditionVariable())
      return reject("an `if` in the body has an initialiser or condition variable");
    return true;
  }
  bool VisitCXXMemberCallExpr(CXXMemberCallExpr *call) {
    const CXXMethodDecl *method = call->getMethodDecl();
    if (!method || !method->isConst())
      return reject("the body calls a member function that may change an object");
    return true;
  }
  bool VisitCXXOperatorCallExpr(CXXOperatorCallExpr *call) {
    if (call->isAssignmentOp())
      return reject("the body assigns through an overloaded operator");
    return true;
  }
};

/// Finds the first thing in a statement that may modify an object: what a
/// search loop must not do on a path that continues to the next iteration.
class EffectScan : public RecursiveASTVisitor<EffectScan> {
public:
  Stmt *write = nullptr;
  std::string what;

  bool found(Stmt *node, const char *reason) {
    if (!write) {
      write = node;
      what = reason;
    }
    return true;
  }
  bool VisitBinaryOperator(BinaryOperator *e) {
    return e->isAssignmentOp() ? found(e, "assignment") : true;
  }
  bool VisitUnaryOperator(UnaryOperator *e) {
    return e->isIncrementDecrementOp() ? found(e, "increment or decrement") : true;
  }
  bool VisitCXXOperatorCallExpr(CXXOperatorCallExpr *e) {
    return e->isAssignmentOp() ? found(e, "assignment operator") : true;
  }
  bool VisitCXXMemberCallExpr(CXXMemberCallExpr *e) {
    const CXXMethodDecl *method = e->getMethodDecl();
    return (!method || !method->isConst()) ? found(e, "non-const member call") : true;
  }
  bool VisitCXXNewExpr(CXXNewExpr *e) { return found(e, "allocation"); }
  bool VisitCXXDeleteExpr(CXXDeleteExpr *e) { return found(e, "deallocation"); }
  bool VisitCXXThrowExpr(CXXThrowExpr *e) { return found(e, "throw"); }
  bool VisitLambdaExpr(LambdaExpr *e) { return found(e, "lambda"); }
};

/// What the exit branch of a search loop does with the loop element and with
/// control flow: a search finds *whether* an element matches, not which one.
class ExitUse : public RecursiveASTVisitor<ExitUse> {
public:
  const VarDecl *element = nullptr;
  bool usesElement = false;
  bool leaves = false;
  bool VisitDeclRefExpr(DeclRefExpr *reference) {
    if (reference->getDecl() == element)
      usesElement = true;
    return true;
  }
  bool VisitBreakStmt(BreakStmt *) { leaves = true; return true; }
  bool VisitContinueStmt(ContinueStmt *) { leaves = true; return true; }
  bool VisitGotoStmt(GotoStmt *) { leaves = true; return true; }
};

/// Peels the casts a macro or an implicit conversion wraps around the
/// expression a developer wrote.
Expr *peel(Expr *expression) {
  while (expression) {
    if (auto *parens = dyn_cast<ParenExpr>(expression)) {
      expression = parens->getSubExpr();
      continue;
    }
    if (auto *cleanups = dyn_cast<ExprWithCleanups>(expression)) {
      expression = cleanups->getSubExpr();
      continue;
    }
    if (auto *materialised = dyn_cast<MaterializeTemporaryExpr>(expression)) {
      expression = materialised->getSubExpr();
      continue;
    }
    if (auto *temporary = dyn_cast<CXXBindTemporaryExpr>(expression)) {
      expression = temporary->getSubExpr();
      continue;
    }
    if (auto *constant = dyn_cast<ConstantExpr>(expression)) {
      expression = constant->getSubExpr();
      continue;
    }
    if (auto *implicit = dyn_cast<ImplicitCastExpr>(expression)) {
      if (implicit->getCastKind() == CK_NoOp) {
        expression = implicit->getSubExpr();
        continue;
      }
    }
    if (auto *staticCast = dyn_cast<CXXStaticCastExpr>(expression)) {
      expression = staticCast->getSubExpr();
      continue;
    }
    break;
  }
  return expression;
}

/// Arithmetic opcode of a compound assignment (`+=` -> `+`).
BinaryOperator::Opcode arithmeticOfAssignment(BinaryOperator::Opcode opcode) {
  switch (opcode) {
  case BO_MulAssign:
    return BO_Mul;
  case BO_DivAssign:
    return BO_Div;
  case BO_RemAssign:
    return BO_Rem;
  case BO_AddAssign:
    return BO_Add;
  case BO_SubAssign:
    return BO_Sub;
  default:
    return BO_Comma;
  }
}

std::string describeStatement(const Stmt *statement) {
  if (isa<ForStmt>(statement))
    return "`for` loop";
  if (isa<CXXForRangeStmt>(statement))
    return "range-based `for` loop";
  if (isa<WhileStmt>(statement))
    return "`while` loop";
  if (isa<DoStmt>(statement))
    return "`do` loop";
  if (isa<SwitchStmt>(statement))
    return "`switch` statement";
  if (isa<CXXTryStmt>(statement))
    return "`try` block";
  if (isa<IndirectGotoStmt>(statement))
    return "indirect `goto`";
  if (isa<GotoStmt>(statement))
    return "`goto` statement";
  if (isa<CXXThrowExpr>(statement))
    return "`throw` expression";
  if (isa<CoreturnStmt>(statement))
    return "coroutine `co_return`";
  return "statement outside the analysed slice";
}

//===----------------------------------------------------------------------===//
// Lowerer
//===----------------------------------------------------------------------===//

class Lowerer {
public:
  Lowerer(ModuleBuilder &module, ASTContext &context, TypeMapper &types,
          const FunctionDecl *function, std::string symbol, bool isProperty)
      : module_(module), context_(context),
        sources_(context.getSourceManager()), types_(types),
        function_(function), symbol_(std::move(symbol)),
        isProperty_(isProperty) {
    cseScopes_.push_back(std::make_unique<CseScope>());
  }

  std::string lower();

private:
  //===--------------------------------------------------------------------===//
  // Locations
  //===--------------------------------------------------------------------===//

  Loc locOf(SourceLocation location) {
    Loc loc;
    if (location.isInvalid()) {
      loc.file = ownerFile_;
      loc.line = 1;
      loc.column = 1;
      return loc;
    }
    PresumedLoc presumed = sources_.getPresumedLoc(location);
    if (presumed.isInvalid()) {
      loc.file = ownerFile_;
      loc.line = 1;
      loc.column = 1;
      return loc;
    }
    loc.file = presumed.getFilename();
    loc.line = presumed.getLine();
    loc.column = presumed.getColumn();
    return loc;
  }

  Loc locOfStmt(const Stmt *statement) {
    return statement ? locOf(statement->getBeginLoc()) : locOf(SourceLocation());
  }

  Loc locOfExpr(const Expr *expression) {
    return expression ? locOf(expression->getExprLoc()) : locOf(SourceLocation());
  }

  //===--------------------------------------------------------------------===//
  // Environment
  //===--------------------------------------------------------------------===//

  /// A record local declared without an initialiser (`Ledger updated;`): the
  /// fields assigned so far.  The `vv.construct` is emitted when the record is
  /// first used as a value, so a field that is written before it is read costs
  /// nothing and one that is read first is an explicit gap.
  struct PendingRecord {
    std::map<std::string, Value> fields;
  };

  void bind(const VarDecl *variable, Value value) {
    pending_.erase(variable);
    env_[variable] = std::move(value);
    if (!variable->getName().empty())
      byName_[variable->getName()] = variable;
  }

  Value lookup(const VarDecl *variable) {
    auto found = env_.find(variable);
    if (found != env_.end())
      return found->second;
    return Value();
  }

  Value materialise(const VarDecl *variable, Loc loc);
  void materialiseAll(Loc loc) {
    std::vector<const VarDecl *> waiting;
    for (const auto &entry : pending_)
      waiting.push_back(entry.first);
    for (const VarDecl *variable : waiting)
      (void)materialise(variable, loc);
  }

  /// Reads a value at a use site.  A captured snapshot is turned back into a
  /// value here (`vv.old`), not at the capture point, so the module shows where
  /// the clause observes the entry-time value (DESIGN §4.4).
  Value readValue(const VarDecl *variable, Loc loc) {
    if (pending_.count(variable))
      return materialise(variable, loc);
    Value value = lookup(variable);
    if (!value.valid() || value.snapshot.empty())
      return value;
    std::string old = emitter_->ssa("vv.old " + value.snapshot + " : " +
                                    VVType::snapshotType(value.type).text + " " +
                                    loc.mlir());
    return Value{old, value.type, std::string()};
  }

  //===--------------------------------------------------------------------===//
  // Diagnostics and gaps
  //===--------------------------------------------------------------------===//

  void recordGap(Loc loc, llvm::StringRef what) {
    Gap gap;
    gap.what = what.str();
    gap.owner = symbol_;
    gap.file = loc.file;
    gap.line = loc.line;
    gap.column = loc.column;
    module_.addGap(gap);
  }

  /// Emits `vv.unsupported` and returns a value the caller can keep using: the
  /// claim that observes it reports the gap instead of silently looking proved.
  Value gapValue(const VVType &type, Loc loc, llvm::StringRef what) {
    recordGap(loc, what);
    if (type.isVoid()) {
      emitter_->ssa("vv.unsupported {what = " + mlirString(what) + "} : " +
                    VVType::unknownType().text + " " + loc.mlir());
      return Value();
    }
    std::string name = emitter_->ssa("vv.unsupported {what = " + mlirString(what) +
                                     "} : " + type.text + " " + loc.mlir());
    return Value{name, type};
  }

  //===--------------------------------------------------------------------===//
  // Primitive emission helpers
  //===--------------------------------------------------------------------===//

  /// A mathematical integer constant.  Domain conditions compare a value
  /// against the source type's bounds, so the literal itself is unbounded.
  /// Bounds of the C++ type an operation is written in, as a clause a reader
  /// can compare against the source.
  std::string describeBounds(const VVType &type) {
    if (!type.isInt())
      return type.text;
    return std::string(type.isSigned ? "signed " : "unsigned ") +
           std::to_string(type.bits) + "-bit range [" +
           std::to_string(type.minValue()) + ", " +
           std::to_string(type.maxValue()) + "]";
  }

  /// Reuses a pure operation when the same operation on the same operands was
  /// already emitted.  Clause/guard implication in the core is by value
  /// identity (`core/analysis/Guards.cpp`), so a guard that checks the same
  /// condition an `ensure` states has to *be* the same SSA value.
  bool cached(llvm::StringRef key, Value *out) {
    for (auto scope = cseScopes_.rbegin(); scope != cseScopes_.rend(); ++scope) {
      auto found = (*scope)->values.find(key);
      if (found == (*scope)->values.end())
        continue;
      *out = found->getValue();
      return true;
    }
    return false;
  }
  void remember(llvm::StringRef key, const Value &value) {
    cseScopes_.back()->values[key] = value;
  }
  /// Enters a branch or a region: values defined inside it are not visible to
  /// the code that follows, so reuse stops at the boundary.
  void pushScope() { cseScopes_.push_back(std::make_unique<CseScope>()); }
  void popScope() {
    if (cseScopes_.size() > 1)
      cseScopes_.pop_back();
  }

  /// An integer literal.  It carries no width of its own: the C++ type of the
  /// *operation* decides the domain bounds, so `x + 1` and `result >= 0` see
  /// the same constant value no matter where it was written.
  Value integerConstant(llvm::StringRef text, Loc loc) {
    const std::string key = "int " + text.str();
    Value hit;
    if (cached(key, &hit))
      return hit;
    std::string name =
        emitter_->ssa("vv.int.const " + text.str() + " " + loc.mlir());
    Value result{name, VVType::intType(/*bits=*/0, /*isSigned=*/true)};
    remember(key, result);
    return result;
  }

  Value intConstant(long long value, Loc loc) {
    return integerConstant(std::to_string(value), loc);
  }

  /// The C++ type an operation is performed in.  A literal has no width, so the
  /// other operand supplies the bounds of the domain obligation.
  VVType arithmeticType(const Value &left, const Value &right) {
    if (left.type.isInt() && left.type.bits != 0)
      return left.type;
    if (right.type.isInt() && right.type.bits != 0)
      return right.type;
    return left.type.isInt() ? left.type : right.type;
  }

  Value stringConstant(llvm::StringRef value, Loc loc) {
    std::string name = emitter_->ssa("vv.string.const " + mlirString(value) + " " +
                                     loc.mlir());
    return Value{name, VVType::stringType()};
  }

  Value boolConstant(bool value, Loc loc) {
    std::string name = emitter_->ssa(
        std::string("arith.constant ") + (value ? "true" : "false") + " " +
        loc.mlir());
    return Value{name, VVType::boolType()};
  }

  Value compareValues(Value left, Value right, llvm::StringRef predicate,
                      Loc loc) {
    const std::string key = "cmp " + left.ssa + " " + right.ssa + " " +
                            predicate.str() + " " + left.type.text + " " +
                            right.type.text;
    Value hit;
    if (cached(key, &hit))
      return hit;
    std::string name = emitter_->ssa(
        "vv.cmp " + left.ssa + ", " + right.ssa + " {predicate = " +
        mlirString(predicate) + "} : " + left.type.text + ", " + right.type.text +
        " " + loc.mlir());
    Value value{name, VVType::boolType()};
    remember(key, value);
    return value;
  }

  Value integerBinary(llvm::StringRef mnemonic, Value left, Value right,
                      Loc loc) {
    std::string name = emitter_->ssa("vv." + mnemonic.str() + " " + left.ssa +
                                     ", " + right.ssa + " : " + left.type.text +
                                     " " + loc.mlir());
    return Value{name, left.type};
  }

  Value boolAnd(Value left, Value right, Loc loc) {
    const std::string key = "arith.andi " + left.ssa + " " + right.ssa;
    Value hit;
    if (cached(key, &hit))
      return hit;
    std::string name = emitter_->ssa("arith.andi " + left.ssa + ", " + right.ssa +
                                     " : i1 " + loc.mlir());
    Value value{name, VVType::boolType()};
    remember(key, value);
    return value;
  }

  Value boolOr(Value left, Value right, Loc loc) {
    const std::string key = "arith.ori " + left.ssa + " " + right.ssa;
    Value hit;
    if (cached(key, &hit))
      return hit;
    std::string name = emitter_->ssa("arith.ori " + left.ssa + ", " + right.ssa +
                                     " : i1 " + loc.mlir());
    Value value{name, VVType::boolType()};
    remember(key, value);
    return value;
  }

  Value boolNot(Value value, Loc loc) {
    const std::string key = "not " + value.ssa;
    Value hit;
    if (cached(key, &hit))
      return hit;
    Value truth = boolConstant(true, loc);
    std::string name = emitter_->ssa("arith.xori " + value.ssa + ", " +
                                     truth.ssa + " : i1 " + loc.mlir());
    Value result{name, VVType::boolType()};
    remember(key, result);
    return result;
  }

  /// The domain obligation of a C++ integer operation: `x + 1` at `INT_MAX`
  /// must not be silently assumed away, so the condition under which the
  /// mathematical `!vv.int` result equals the machine result is emitted as a
  /// `vv.require` at the operation's own location and recorded on the
  /// function's declared domain (DESIGN §5.1).
  void emitDomainObligation(Value condition, Loc loc, llvm::StringRef reason) {
    emitter_->op("vv.require " + condition.ssa + " {vv.kind = \"domain\", "
                 "vv.reason = " +
                 mlirString(reason) + "} " + loc.mlir());
    std::string note = reason.str() + " up to " + loc.shortText();
    if (!llvm::is_contained(domainNotes_, note))
      domainNotes_.push_back(std::move(note));
  }

  /// The source text of an operation, so a domain clause reads like the
  /// developer wrote it (`x + 1`) instead of a machine description.
  std::string sourceTextOf(SourceRange range) {
    if (range.isInvalid())
      return {};
    llvm::StringRef text = clang::Lexer::getSourceText(
        CharSourceRange::getTokenRange(range), sources_, context_.getLangOpts());
    std::string trimmed = text.trim().str();
    // Collapse newlines so the clause stays one line in the report.
    for (char &character : trimmed)
      if (character == '\n' || character == '\t')
        character = ' ';
    return trimmed;
  }

  Value coerce(Value value, const VVType &target, Loc loc,
               llvm::StringRef context) {
    if (!value.valid())
      return value;
    if (value.type.text == target.text)
      return value;
    if (target.isBool() && value.type.isInt()) {
      Value zero = intConstant(0, loc);
      return compareValues(value, zero, "ne", loc);
    }
    if (target.isInt() && value.type.isBool()) {
      // `bool` promotes to `int` in C++ expressions (`flag == true` compares
      // ints), so the conversion has to keep its meaning: false is 0, true is 1.
      Value one = intConstant(1, loc);
      Value zero = intConstant(0, loc);
      std::string name = emitter_->ssa("arith.select " + value.ssa + ", " +
                                       one.ssa + ", " + zero.ssa + " : " +
                                       target.text + " " + loc.mlir());
      return Value{name, target};
    }
    if (target.isString() && value.type.isString())
      return value;
    return gapValue(target, loc,
                    context.str() + ": cannot convert " + value.type.text +
                        " to " + target.text);
  }

  Value asBool(Value value, Loc loc, llvm::StringRef context) {
    if (!value.valid())
      return gapValue(VVType::boolType(), loc, context.str() + ": no condition");
    if (value.type.isBool())
      return value;
    if (value.type.isInt()) {
      Value zero = intConstant(0, loc);
      return compareValues(value, zero, "ne", loc);
    }
    return gapValue(VVType::boolType(), loc,
                    context.str() + ": " + value.type.text + " is not a condition");
  }

  //===--------------------------------------------------------------------===//
  // Integer overflow
  //===--------------------------------------------------------------------===//

  /// `lhs (op) rhs` stays inside the source type's range.
  Value overflowCondition(BinaryOperator::Opcode opcode, Value left,
                          Value right, const VVType &type, Loc loc) {
    const long long low = type.minValue();
    const long long high = type.maxValue();
    Value maxValue = intConstant(high, loc);
    Value minValue = intConstant(low, loc);
    Value highLimit =
        opcode == BO_Add ? integerBinary("sub", maxValue, right, loc)
                         : integerBinary("add", maxValue, right, loc);
    Value lowLimit =
        opcode == BO_Add ? integerBinary("sub", minValue, right, loc)
                         : integerBinary("add", minValue, right, loc);
    Value belowHigh = compareValues(left, highLimit, "sle", loc);
    Value aboveLow = compareValues(left, lowLimit, "sge", loc);
    return boolAnd(belowHigh, aboveLow, loc);
  }

  Value divisionCondition(Value dividend, Value divisor,
                          const VVType &type, Loc loc) {
    Value zero = intConstant(0, loc);
    Value nonzero = compareValues(divisor, zero, "ne", loc);
    Value minValue = intConstant(type.minValue(), loc);
    Value negativeOne = intConstant(-1, loc);
    Value isMin = compareValues(dividend, minValue, "eq", loc);
    Value isNegOne = compareValues(divisor, negativeOne, "eq", loc);
    Value both = boolAnd(isMin, isNegOne, loc);
    Value notBoth = boolNot(both, loc);
    return boolAnd(nonzero, notBoth, loc);
  }

  /// Unary minus overflows only at the type's minimum value.
  Value negationCondition(Value operand, const VVType &type, Loc loc) {
    Value minValue = intConstant(type.minValue(), loc);
    Value isMin = compareValues(operand, minValue, "eq", loc);
    return boolNot(isMin, loc);
  }

  //===--------------------------------------------------------------------===//
  // Statements
  //===--------------------------------------------------------------------===//

  void statement(Stmt *statement);
  void lowerCompound(CompoundStmt *compound);
  void lowerDeclStmt(DeclStmt *declaration);
  void lowerVarDecl(VarDecl *variable);
  /// A default-constructed record takes each field from its default member
  /// initialiser; a vector is the empty sequence and a string the empty string.
  /// Any other field stays unassigned, so reading it first is an explicit gap.
  void defaultFields(QualType type, const VVType &record, Loc loc,
                     PendingRecord &pending);
  Value emptySequence(const VVType &type, Loc loc);
  void lowerReturn(ReturnStmt *returned);
  void lowerIf(IfStmt *branch);
  void lowerSwitch(SwitchStmt *statement);
  void lowerBreak(BreakStmt *statement);
  /// A range-based `for` that carries one value and never leaves early is a
  /// `vv.fold`; any other shape is a located gap.
  void lowerRangeFor(CXXForRangeStmt *loop);
  /// Shape A: `for (T x : seq) { if (P(x)) { ...; return R; } }` is a `vv.any`
  /// followed by a branch.  Returns true when it handled the loop (either as a
  /// search or as a located gap that says why it is not one).
  bool lowerSearchLoop(CXXForRangeStmt *loop, const VarDecl *element,
                       QualType declared);
  /// `if` inside a fold body: a region cannot hold branches between blocks, so
  /// the branch is an `scf.if` yielding the carried value.
  void lowerStructuredIf(IfStmt *branch);
  void lowerUnsupported(Stmt *statement, llvm::StringRef what);
  void emitGapAndRebind(Loc loc, llvm::StringRef what,
                        const std::vector<const VarDecl *> &variables);
  std::vector<const VarDecl *> assignedVars(Stmt *statement);
  std::vector<const VarDecl *> assignedVarsIn(const std::vector<Stmt *> &statements);
  void emitBranchTo(llvm::StringRef label,
                    const std::vector<const VarDecl *> &variables,
                    Loc loc);
  /// Block arguments for a join: a fresh name per merged variable, plus the
  /// `(values : types)` text a branch into that block needs.
  std::vector<std::pair<std::string, std::string>>
  mergedArguments(const std::vector<const VarDecl *> &variables,
                  const llvm::DenseMap<const VarDecl *, Value> &types);
  std::string branchOperands(const std::vector<const VarDecl *> &variables);

  //===--------------------------------------------------------------------===//
  // Expressions
  //===--------------------------------------------------------------------===//

  Value expression(Expr *expression);
  Value declReference(DeclRefExpr *reference, Loc loc);
  Value memberReference(MemberExpr *member, Loc loc);
  Value binary(BinaryOperator *binary, Loc loc);
  Value arithmetic(BinaryOperator::Opcode opcode, Expr *lhs, Expr *rhs, Loc loc);
  Value comparison(BinaryOperator::Opcode opcode, Expr *lhs, Expr *rhs, Loc loc);
  Value logical(BinaryOperator *binary, Loc loc);
  Value unary(UnaryOperator *unary, Loc loc);
  Value conditional(ConditionalOperator *conditional, Loc loc);
  Value call(CallExpr *call, Loc loc);
  Value operatorCall(CXXOperatorCallExpr *call, Loc loc);
  Value construct(Expr *expression, const VVType &record, Loc loc);
  Value assignment(Expr *lhs, Value value, Loc loc);
  Value assignToVariable(VarDecl *variable, Value value, Loc loc);
  Value assignToField(MemberExpr *member, Value value, Loc loc);

  //===--------------------------------------------------------------------===//
  // Calls
  //===--------------------------------------------------------------------===//

  /// A source check the developer wrote, in the shape the guard analysis
  /// expects: the condition under which execution continues, what happens when
  /// it does not hold, and where the check is.
  struct GuardCheck {
    bool recognised = false;
    Value condition;
    std::string failure;
    Loc loc;
  };

  GuardCheck classifyAssert(clang::Stmt *statement);
  GuardCheck classifyRefusalIf(IfStmt *statement);
  GuardCheck negationOf(Expr *checked, Loc loc, llvm::StringRef context);
  void emitEntryGuard(const GuardCheck &guard);
  /// One guard per clause, at the clause's location: the analysis matches a
  /// clause to its guard by position, so the exit guard carries the clause's
  /// location and records where the check itself runs.
  void emitExitGuards(const GuardCheck &guard);
  bool spelledInAssertHeader(clang::Stmt *statement);
  /// An `ensure` clause already emitted in this function: the exit guard for a
  /// check must be observable at the clause's own position.
  struct EnsureSite {
    Loc loc;
  };
  void noteEnsureSite(const EnsureSite &site);
  std::vector<EnsureSite> ensureSites_;
  std::optional<GuardCheck> pendingExitGuard_;
  /// Set once an `on reject` clause was emitted at a refusing guard.
  bool rejectClausesEmitted_ = false;

  /// Member calls on a vector or string value: length queries and appends.
  Value memberCall(CXXMemberCallExpr *callExpression, Loc loc);

  bool isDSL(const FunctionDecl *function, llvm::StringRef name) const;
  /// `llvm_unreachable`/`__builtin_unreachable`: the source says this path
  /// cannot happen.  It becomes an explicit assumption, never a silent drop.
  Value markUnreachable(Loc loc, llvm::StringRef reason);
  bool isUnreachableMarker(const FunctionDecl *function) const;
  Value dslRequire(CallExpr *call, Loc loc, bool onReject);
  Value dslEnsure(CallExpr *call, Loc loc, bool onReject);
  Value dslSnapshot(CallExpr *call, Loc loc);
  Value analysedCall(const FunctionDecl *callee, CallExpr *call, Loc loc);
  Value opaqueCall(const FunctionDecl *callee, CallExpr *call, Loc loc);
  std::string argumentText(Expr *expression, llvm::StringRef fallback);

  //===--------------------------------------------------------------------===//
  // Contracts
  //===--------------------------------------------------------------------===//

  void emitContract();
  void emitContractRequires();
  /// Wraps one clause in `vv.trust_scope` when the contract is a trusted
  /// declaration (`verify: unsafe_proved`).
  void openTrustScope(Loc loc);
  void closeTrustScope(Loc loc);
  bool trustedContract() const { return contract_.isUnsafe(); }
  void captureOldValues();
  void emitContractEnsures(Value result, Loc loc);
  /// One postcondition at one observation point.
  void emitEnsureClause(const ContractClause &clause, Value result, Loc loc);
  /// The `on reject` postconditions, at the refusing guard: they describe the
  /// state at refusal, so they must not be observed on a normal return.
  void emitRejectClauses(Loc loc);
  Value lowerCondition(const ConditionExpr &condition, Loc loc);

  //===--------------------------------------------------------------------===//
  // State
  //===--------------------------------------------------------------------===//

  ModuleBuilder &module_;
  ASTContext &context_;
  SourceManager &sources_;
  TypeMapper &types_;
  const FunctionDecl *function_;
  std::string symbol_;
  bool isProperty_ = false;
  std::string ownerFile_;
  std::string contractFile_;

  std::unique_ptr<FunctionEmitter> emitter_;
  llvm::DenseMap<const VarDecl *, Value> env_;
  llvm::StringMap<const VarDecl *> byName_;
  VVType returnType_;
  bool returnsVoid_ = true;
  Contract contract_;
  Value currentResult_;
  llvm::StringMap<Value> oldValues_;
  /// Pure operations already emitted, keyed by their printed form without the
  /// result name.  One scope per control-flow context: a value defined inside a
  /// branch must not be reused in a sibling branch or after a join.
  struct CseScope {
    llvm::StringMap<Value> values;
  };
  std::vector<std::unique_ptr<CseScope>> cseScopes_;
  /// Greater than zero while lowering the body of a fold.
  int structuredDepth_ = 0;
  llvm::DenseMap<const VarDecl *, PendingRecord> pending_;
  std::vector<std::string> domainNotes_;
  std::vector<std::string> dependencies_;
  std::vector<std::string> assumptions_;

  /// Target of a `break` in the construct being lowered: the join block and the
  /// values it joins.  Innermost target last.
  struct BreakTarget {
    std::string label;
    std::vector<const VarDecl *> merged;
  };
  std::vector<BreakTarget> breakTargets_;
};

//===----------------------------------------------------------------------===//
// Statements
//===----------------------------------------------------------------------===//

void Lowerer::statement(Stmt *current) {
  if (!current)
    return;
  if (auto *compound = dyn_cast<CompoundStmt>(current)) {
    lowerCompound(compound);
    return;
  }
  if (auto *declaration = dyn_cast<DeclStmt>(current)) {
    lowerDeclStmt(declaration);
    return;
  }
  if (auto *returned = dyn_cast<ReturnStmt>(current)) {
    lowerReturn(returned);
    return;
  }
  if (auto *branch = dyn_cast<IfStmt>(current)) {
    lowerIf(branch);
    return;
  }
  if (auto *selection = dyn_cast<SwitchStmt>(current)) {
    lowerSwitch(selection);
    return;
  }
  if (auto *breakStatement = dyn_cast<BreakStmt>(current)) {
    lowerBreak(breakStatement);
    return;
  }
  if (isa<NullStmt>(current))
    return;
  if (auto *rangeLoop = dyn_cast<CXXForRangeStmt>(current)) {
    lowerRangeFor(rangeLoop);
    return;
  }
  if (auto *expressionStatement = dyn_cast<Expr>(current)) {
    (void)expression(expressionStatement);
    return;
  }
  lowerUnsupported(current, describeStatement(current));
}

void Lowerer::lowerCompound(CompoundStmt *compound) {
  std::vector<Stmt *> statements(compound->body().begin(),
                                 compound->body().end());
  for (size_t index = 0; index < statements.size(); ++index) {
    Stmt *child = statements[index];
    if (emitter_->terminated())
      return; // statements after a `return` are unreachable

    // A source check that refuses: `assert(P)`, `if (!P) throw`, `if (!P)
    // return reject`, `if (!P) log()`.
    GuardCheck guard;
    if (structuredDepth_ == 0) {
      guard = classifyAssert(child);
      if (!guard.recognised)
        if (auto *branch = dyn_cast<IfStmt>(child))
          guard = classifyRefusalIf(branch);
    }
    if (guard.recognised) {
      Stmt *next = index + 1 < statements.size() ? statements[index + 1] : nullptr;
      if (guard.failure == "raise" && isa_and_nonnull<ReturnStmt>(next)) {
        // The check protects the value the return hands back; the guard is
        // emitted immediately before that return.
        pendingExitGuard_ = guard;
      } else {
        emitEntryGuard(guard);
        // A refusing guard is the observation point for `on reject` clauses:
        // the code before it has run, the code after it has not.
        if (guard.failure == "reject")
          emitRejectClauses(locOfStmt(child));
      }
      continue;
    }

    // `-DNDEBUG` removes the assert from the program: no guard is invented, and
    // the path it used to protect is a recorded gap.
    if (isa<Expr>(child) && spelledInAssertHeader(child)) {
      Loc loc = locOfStmt(child);
      recordGap(loc, "`assert(...)` is compiled out by NDEBUG: this path has no "
                     "guard");
      emitter_->ssa("vv.unsupported {what = \"assert(...) is compiled out by "
                    "NDEBUG, so this path has no guard\"} : !vv.unknown " +
                    loc.mlir());
      continue;
    }
    statement(child);
  }
}

void Lowerer::lowerDeclStmt(DeclStmt *declaration) {
  for (Decl *declared : declaration->decls()) {
    if (auto *variable = dyn_cast<VarDecl>(declared))
      lowerVarDecl(variable);
  }
}

Value Lowerer::emptySequence(const VVType &type, Loc loc) {
  return Value{emitter_->ssa("vv.seq.empty : " + type.text + " " + loc.mlir()),
               type};
}

void Lowerer::defaultFields(QualType type, const VVType &record, Loc loc,
                            PendingRecord &pending) {
  const auto *recordType = type.getCanonicalType()->getAs<RecordType>();
  if (!recordType)
    return;
  const RecordDecl *declaration = recordType->getDecl()->getDefinition();
  if (!declaration)
    return;
  for (const FieldDecl *field : declaration->fields()) {
    const VVType *fieldType = record.fieldType(field->getName());
    if (!fieldType)
      continue;
    Value value;
    if (const Expr *initialiser = field->getInClassInitializer()) {
      value = coerce(expression(const_cast<Expr *>(initialiser)), *fieldType, loc,
                     "default member initialiser of `" +
                         field->getNameAsString() + "`");
    } else if (fieldType->isSeq()) {
      value = emptySequence(*fieldType, loc);
    } else if (fieldType->isString()) {
      value = stringConstant("", loc);
    }
    if (value.valid())
      pending.fields[field->getNameAsString()] = value;
  }
}

void Lowerer::lowerVarDecl(VarDecl *variable) {
  Loc loc = locOf(variable->getLocation());
  MappedType mapped = types_.map(variable->getType());
  if (!mapped.gap.empty())
    recordGap(loc, "local `" + variable->getNameAsString() + "`: " + mapped.gap);

  Expr *initialiser = variable->getInit();
  // A record local with no initialiser is not a value yet: each field gets its
  // value when it is written, and reading one before writing it is a gap.
  bool defaultConstructed = false;
  if (const auto *construct_ = dyn_cast_or_null<CXXConstructExpr>(initialiser))
    defaultConstructed = construct_->getNumArgs() == 0 &&
                         construct_->getConstructor() &&
                         !construct_->getConstructor()->isCopyOrMoveConstructor();
  if (mapped.type.isRecord() && (!initialiser || defaultConstructed)) {
    PendingRecord defaults;
    defaultFields(variable->getType(), mapped.type, loc, defaults);
    pending_[variable] = std::move(defaults);
    Value placeholder{std::string(), mapped.type};
    env_[variable] = placeholder;
    if (!variable->getName().empty())
      byName_[variable->getName()] = variable;
    return;
  }
  if (!initialiser) {
    // An uninitialised local has no value to model; the gap keeps a later read
    // from looking like a known value.
    Value gap = gapValue(mapped.type, loc,
                         "local `" + variable->getNameAsString() +
                             "` has no initialiser");
    bind(variable, gap);
    return;
  }
  Value value = expression(initialiser);
  value = coerce(std::move(value), mapped.type, loc,
                 "initialiser of `" + variable->getNameAsString() + "`");
  bind(variable, std::move(value));
}

void Lowerer::lowerReturn(ReturnStmt *returned) {
  Loc loc = locOf(returned->getBeginLoc());
  Value value;
  if (returned->getRetValue()) {
    value = expression(returned->getRetValue());
    value = coerce(std::move(value), returnType_, locOfExpr(returned->getRetValue()),
                   "return value");
  }
  emitContractEnsures(value, loc);
  if (pendingExitGuard_) {
    emitExitGuards(*pendingExitGuard_);
    pendingExitGuard_.reset();
  }
  if (value.valid())
    emitter_->op("return " + value.ssa + " : " + value.type.text + " " + loc.mlir());
  else
    emitter_->op("return " + loc.mlir());
  emitter_->terminate();
}

std::vector<const VarDecl *> Lowerer::assignedVars(Stmt *statement) {
  std::vector<const VarDecl *> result;
  if (!statement)
    return result;
  AssignCollector collector;
  collector.TraverseStmt(statement);
  for (const VarDecl *variable : collector.assigned) {
    if (collector.declared.contains(variable))
      continue; // declared inside: not visible after the construct
    auto found = env_.find(variable);
    if (found == env_.end())
      continue;
    if (!found->second.valid() || found->second.type.isVoid())
      continue;
    result.push_back(variable);
  }
  return result;
}

void Lowerer::emitBranchTo(llvm::StringRef label,
                           const std::vector<const VarDecl *> &variables,
                           Loc loc) {
  if (variables.empty()) {
    emitter_->op("cf.br " + label.str() + " " + loc.mlir());
    emitter_->terminate();
    return;
  }
  std::string operands;
  std::string types;
  for (size_t index = 0; index < variables.size(); ++index) {
    if (index != 0) {
      operands += ", ";
      types += ", ";
    }
    operands += lookup(variables[index]).ssa;
    types += lookup(variables[index]).type.text;
  }
  emitter_->op("cf.br " + label.str() + "(" + operands + " : " + types + ") " +
               loc.mlir());
  emitter_->terminate();
}

void Lowerer::lowerIf(IfStmt *branch) {
  if (structuredDepth_ > 0) {
    lowerStructuredIf(branch);
    return;
  }
  Loc loc = locOfStmt(branch);
  if (branch->getInit() || branch->getConditionVariableDeclStmt()) {
    lowerUnsupported(branch, "`if` with an initialiser or condition variable");
    return;
  }
  if (!branch->getCond()) {
    lowerUnsupported(branch, "`if` without a condition");
    return;
  }

  materialiseAll(locOfStmt(branch));
  Value condition = asBool(expression(branch->getCond()), locOfExpr(branch->getCond()),
                           "`if` condition");
  std::string thenLabel = emitter_->label("then");
  std::string elseLabel = emitter_->label("else");
  std::string joinLabel = emitter_->label("join");
  emitter_->op("cf.cond_br " + condition.ssa + ", " + thenLabel + ", " +
               elseLabel + " " + locOf(branch->getIfLoc()).mlir());
  emitter_->terminate();

  // Variables both branches may change are merged as block arguments, so the
  // join keeps single assignment and the source order of evaluation.
  std::vector<const VarDecl *> merged = assignedVars(branch->getThen());
  for (const VarDecl *variable : assignedVars(branch->getElse()))
    if (!llvm::is_contained(merged, variable))
      merged.push_back(variable);

  std::vector<std::pair<std::string, std::string>> arguments;
  std::vector<std::string> argumentNames;
  for (const VarDecl *variable : merged) {
    std::string name = emitter_->fresh();
    arguments.emplace_back(name, lookup(variable).type.text);
    argumentNames.push_back(name);
  }

  llvm::DenseMap<const VarDecl *, Value> entry = env_;

  emitter_->beginBlock(thenLabel, {});
  pushScope();
  if (branch->getThen())
    statement(branch->getThen());
  popScope();
  if (!emitter_->terminated())
    emitBranchTo(joinLabel, merged, loc);

  env_ = entry;
  emitter_->beginBlock(elseLabel, {});
  pushScope();
  if (branch->getElse())
    statement(branch->getElse());
  popScope();
  if (!emitter_->terminated())
    emitBranchTo(joinLabel, merged, loc);

  env_ = entry;
  emitter_->beginBlock(joinLabel, arguments);
  for (size_t index = 0; index < merged.size(); ++index) {
    Value merged_value{argumentNames[index], env_[merged[index]].type};
    bind(merged[index], std::move(merged_value));
  }
}

std::vector<const VarDecl *>
Lowerer::assignedVarsIn(const std::vector<Stmt *> &statements) {
  std::vector<const VarDecl *> result;
  for (Stmt *statement : statements) {
    for (const VarDecl *variable : assignedVars(statement))
      if (!llvm::is_contained(result, variable))
        result.push_back(variable);
  }
  return result;
}

std::vector<std::pair<std::string, std::string>>
Lowerer::mergedArguments(const std::vector<const VarDecl *> &variables,
                         const llvm::DenseMap<const VarDecl *, Value> &types) {
  std::vector<std::pair<std::string, std::string>> arguments;
  for (const VarDecl *variable : variables) {
    auto found = types.find(variable);
    if (found == types.end())
      continue;
    arguments.emplace_back(emitter_->fresh(), found->second.type.text);
  }
  return arguments;
}

std::string Lowerer::branchOperands(const std::vector<const VarDecl *> &variables) {
  if (variables.empty())
    return {};
  std::string values;
  std::string types;
  for (size_t index = 0; index < variables.size(); ++index) {
    if (index != 0) {
      values += ", ";
      types += ", ";
    }
    values += lookup(variables[index]).ssa;
    types += lookup(variables[index]).type.text;
  }
  return "(" + values + " : " + types + ")";
}

Value Lowerer::materialise(const VarDecl *variable, Loc loc) {
  auto pending = pending_.find(variable);
  if (pending == pending_.end())
    return lookup(variable);
  Value base = lookup(variable);
  std::vector<Value> values;
  std::string fields;
  for (const auto &entry : base.type.fields) {
    if (!fields.empty())
      fields += ", ";
    fields += mlirString(entry.first);
    auto assigned = pending->second.fields.find(entry.first);
    if (assigned != pending->second.fields.end()) {
      values.push_back(assigned->second);
      continue;
    }
    values.push_back(gapValue(entry.second, loc,
                              "field `" + entry.first + "` of `" +
                                  variable->getNameAsString() +
                                  "` is read before it is assigned"));
  }
  std::string name = emitter_->ssa(
      "vv.construct(" + joinSSA(values) + ") {fields = [" + fields + "]} : " +
      joinTypes(values) + " -> " + base.type.text + " " + loc.mlir());
  Value record{name, base.type};
  bind(variable, record);
  return record;
}


bool Lowerer::spelledInAssertHeader(clang::Stmt *statement) {
  if (!statement)
    return false;
  std::vector<clang::Stmt *> pending{statement};
  while (!pending.empty()) {
    clang::Stmt *current = pending.back();
    pending.pop_back();
    SourceLocation location = current->getBeginLoc();
    if (location.isValid()) {
      SourceLocation spelling = sources_.getSpellingLoc(location);
      PresumedLoc presumed = sources_.getPresumedLoc(spelling);
      if (!presumed.isInvalid() &&
          llvm::StringRef(presumed.getFilename()).ends_with("assert.h"))
        return true;
    }
    for (clang::Stmt *child : current->children())
      if (child)
        pending.push_back(child);
  }
  return false;
}

/// `assert(P)` as the preprocessor leaves it: `P ? (void)0 : __assert_fail(...)`.
/// With `-DNDEBUG` that expansion is gone, and the caller records the hole.
Lowerer::GuardCheck Lowerer::classifyAssert(clang::Stmt *statement) {
  GuardCheck guard;
  auto *expressionStatement = dyn_cast_or_null<Expr>(statement);
  if (!expressionStatement)
    return guard;
  Expr *condition = nullptr;
  Expr *failing = nullptr;
  if (auto *conditional = dyn_cast<ConditionalOperator>(peel(expressionStatement))) {
    condition = conditional->getCond();
    failing = conditional->getFalseExpr();
  }
  if (!condition || !failing)
    return guard;
  // The failing branch must be the assert runtime, so a ternary a developer
  // wrote is not mistaken for a guard.
  const FunctionDecl *callee = nullptr;
  if (auto *call = dyn_cast_or_null<CallExpr>(peel(failing)))
    callee = call->getDirectCallee();
  if (!callee || !callee->getName().contains("assert"))
    return guard;
  if (!spelledInAssertHeader(failing))
    return guard;

  guard.recognised = true;
  guard.failure = "raise";
  guard.loc = locOfExpr(condition);
  // `assert` refuses by raising: the condition it requires is the one it names.
  guard.condition = asBool(expression(condition), guard.loc, "`assert` condition");
  return guard;
}

/// `if (!P) <refusal>`: the condition under which execution continues is `P`.
Lowerer::GuardCheck Lowerer::classifyRefusalIf(IfStmt *statement) {
  GuardCheck guard;
  if (!statement || statement->getElse() || statement->getInit() ||
      statement->getConditionVariableDeclStmt() || !statement->getCond() ||
      !statement->getThen())
    return guard;

  // `if (!P)` is the shape the design writes its guards in.
  bool negatedForm = false;
  if (auto *unary = dyn_cast_or_null<UnaryOperator>(peel(statement->getCond())))
    negatedForm = unary->getOpcode() == UO_LNot;

  // What running the branch means for the caller.
  std::string failure;
  std::vector<clang::Stmt *> body;
  if (auto *compound = dyn_cast<CompoundStmt>(statement->getThen())) {
    for (clang::Stmt *child : compound->body())
      if (!isa<NullStmt>(child))
        body.push_back(child);
  } else {
    body.push_back(statement->getThen());
  }
  if (body.empty())
    return guard;

  bool hasThrow = false;
  bool hasReturn = false;
  bool hasCall = false;
  bool hasOther = false;
  for (clang::Stmt *child : body) {
    clang::Stmt *inner = child;
    while (auto *cleanups = dyn_cast<ExprWithCleanups>(inner))
      inner = cleanups->getSubExpr();
    if (isa<CXXThrowExpr>(inner)) {
      hasThrow = true;
      continue;
    }
    if (isa<ReturnStmt>(child)) {
      hasReturn = true;
      continue;
    }
    if (auto *expressionStatement = dyn_cast<Expr>(inner)) {
      if (isa<CallExpr>(expressionStatement) ||
          isa<CXXOperatorCallExpr>(expressionStatement) ||
          isa<CXXConstructExpr>(expressionStatement)) {
        hasCall = true;
        continue;
      }
    }
    hasOther = true;
  }
  if (hasThrow)
    failure = "raise";
  else if (hasReturn && negatedForm)
    // `if (!P) return <rejection>` refuses; `if (Q) return <value>` is ordinary
    // control flow, not a guard, and must keep being lowered as one.
    failure = "reject";
  else if (hasReturn)
    return guard;
  else if (hasCall && !hasOther)
    // It runs only when the condition fails and it does not refuse: the source
    // records the bad value and carries on, which the analysis must see.
    failure = "log";
  else
    return guard; // a branch that does real work is control flow, not a guard

  guard.recognised = true;
  guard.failure = failure;
  guard.loc = locOf(statement->getIfLoc());
  GuardCheck continuation =
      negationOf(statement->getCond(), guard.loc, "guard");
  guard.condition = continuation.condition;
  return guard;
}

/// The condition under which execution continues past `if (<checked>) <refuse>`.
Lowerer::GuardCheck Lowerer::negationOf(Expr *checked, Loc loc,
                                        llvm::StringRef context) {
  GuardCheck guard;
  guard.recognised = true;
  guard.loc = loc;
  Expr *inner = peel(checked);
  // `if (!P)` continues when `P` holds: use `P` itself, so a clause written as
  // `P` and the guard share one SSA value.
  if (auto *unary = dyn_cast_or_null<UnaryOperator>(inner))
    if (unary->getOpcode() == UO_LNot) {
      guard.condition = asBool(expression(unary->getSubExpr()),
                               locOfExpr(unary->getSubExpr()),
                               context.str() + " condition");
      return guard;
    }
  // `if (P)` continues when `P` fails.  A comparison is complemented rather
  // than negated, so `if (x < 0)` and a clause `x >= 0` agree by construction.
  if (auto *binary = dyn_cast_or_null<BinaryOperator>(inner)) {
    BinaryOperator::Opcode complement = BO_Comma;
    switch (binary->getOpcode()) {
    case BO_LT:
      complement = BO_GE;
      break;
    case BO_LE:
      complement = BO_GT;
      break;
    case BO_GT:
      complement = BO_LE;
      break;
    case BO_GE:
      complement = BO_LT;
      break;
    case BO_EQ:
      complement = BO_NE;
      break;
    case BO_NE:
      complement = BO_EQ;
      break;
    default:
      break;
    }
    if (complement != BO_Comma) {
      guard.condition = comparison(complement, binary->getLHS(),
                                   binary->getRHS(), locOf(binary->getOperatorLoc()));
      return guard;
    }
  }
  Value value = asBool(expression(checked), loc, context.str() + " condition");
  guard.condition = boolNot(value, loc);
  return guard;
}

void Lowerer::emitEntryGuard(const GuardCheck &guard) {
  emitter_->op("vv.guard " + guard.condition.ssa +
               " {kind = \"entry\", failure = " + mlirString(guard.failure) + "} " +
               guard.loc.mlir());
}

void Lowerer::emitExitGuards(const GuardCheck &guard) {
  // One guard per clause, at the clause's own observation point: the analysis
  // credits a clause with the guard that is reported at its position.
  for (const EnsureSite &site : ensureSites_)
    emitter_->op("vv.guard " + guard.condition.ssa +
                 " {kind = \"exit\", failure = " + mlirString(guard.failure) +
                 ", vv.checked_at = " + mlirString(guard.loc.shortText()) + "} " +
                 site.loc.mlir());
}

void Lowerer::noteEnsureSite(const EnsureSite &site) {
  for (const EnsureSite &existing : ensureSites_)
    if (existing.loc.file == site.loc.file && existing.loc.line == site.loc.line &&
        existing.loc.column == site.loc.column)
      return;
  ensureSites_.push_back(site);
}

void Lowerer::lowerStructuredIf(IfStmt *branch) {
  Loc loc = locOfStmt(branch);
  if (!branch->getCond()) {
    lowerUnsupported(branch, "`if` without a condition");
    return;
  }
  materialiseAll(loc);
  Value condition = asBool(expression(branch->getCond()), locOfExpr(branch->getCond()),
                           "`if` condition");
  std::vector<const VarDecl *> merged = assignedVars(branch->getThen());
  for (const VarDecl *variable : assignedVars(branch->getElse()))
    if (!llvm::is_contained(merged, variable))
      merged.push_back(variable);
  if (merged.size() > 1) {
    lowerUnsupported(branch, "`if` in a fold body that assigns several variables");
    return;
  }

  const llvm::DenseMap<const VarDecl *, Value> entry = env_;
  std::string result;
  std::string type;
  if (merged.empty()) {
    emitter_->openRegion("scf.if " + condition.ssa);
  } else {
    type = lookup(merged[0]).type.text;
    result = emitter_->openValueRegion("scf.if " + condition.ssa + " -> (" + type + ")");
  }
  auto yieldCurrent = [&]() {
    if (merged.empty())
      return;
    Value current = lookup(merged[0]);
    emitter_->op("scf.yield " + current.ssa + " : " + type + " " + loc.mlir());
  };
  pushScope();
  statement(branch->getThen());
  yieldCurrent();
  popScope();
  if (!merged.empty() || branch->getElse()) {
    emitter_->openElse();
    env_ = entry;
    pushScope();
    if (branch->getElse())
      statement(branch->getElse());
    yieldCurrent();
    popScope();
  }
  emitter_->closeRegion(loc);
  env_ = entry;
  if (!merged.empty())
    bind(merged[0], Value{result, lookup(merged[0]).type});
}

bool Lowerer::lowerSearchLoop(CXXForRangeStmt *loop, const VarDecl *element,
                              QualType declared) {
  Loc loc = locOfStmt(loop);
  std::vector<Stmt *> items;
  if (auto *compound = dyn_cast<CompoundStmt>(loop->getBody()))
    for (Stmt *child : compound->body())
      items.push_back(child);
  else
    items.push_back(loop->getBody());

  auto endsInReturn = [](Stmt *branch) -> bool {
    Stmt *last = branch;
    if (auto *compound = dyn_cast_or_null<CompoundStmt>(branch)) {
      if (compound->body_empty())
        return false;
      last = compound->body_back();
    }
    return isa_and_nonnull<ReturnStmt>(last);
  };
  IfStmt *exitIf = nullptr;
  unsigned exits = 0;
  std::vector<Stmt *> others;
  for (Stmt *item : items) {
    if (isa<NullStmt>(item))
      continue;
    auto *branch = dyn_cast<IfStmt>(item);
    if (branch && branch->getThen() && endsInReturn(branch->getThen())) {
      ++exits;
      if (!exitIf)
        exitIf = branch;
      continue;
    }
    others.push_back(item);
  }
  // No exit branch: not a search, the fold lowering decides what it is.
  if (!exitIf)
    return false;

  auto notASearch = [&](const std::string &why) -> bool {
    lowerUnsupported(loop, "range-based `for` loop that leaves early and is not a search: " + why);
    return true;
  };
  auto describeWrite = [&](const EffectScan &scan) -> std::string {
    return "`" + sourceTextOf(scan.write->getSourceRange()) + "` (" + scan.what +
           " at " + locOfStmt(scan.write).shortText() + ")";
  };

  if (exits > 1)
    return notASearch("it has several exit branches");
  if (exitIf->getElse())
    return notASearch("the exit `if` has an `else`, which runs on a path that continues the loop");
  if (exitIf->getInit() || exitIf->getConditionVariable())
    return notASearch("the exit `if` has an initialiser or condition variable");
  {
    EffectScan scan;
    for (Stmt *other : others)
      scan.TraverseStmt(other);
    if (scan.write)
      return notASearch("the continuing path writes " + describeWrite(scan));
  }
  {
    EffectScan scan;
    scan.TraverseStmt(exitIf->getCond());
    if (scan.write)
      return notASearch("the exit condition has an effect: " + describeWrite(scan));
  }
  if (!others.empty())
    return notASearch("the body computes values before the exit test, which a search does not carry between iterations");
  ExitUse uses;
  uses.element = element;
  uses.TraverseStmt(exitIf->getThen());
  if (uses.leaves)
    return notASearch("the exit branch leaves the loop with `break`, `continue` or `goto` instead of returning");
  if (uses.usesElement)
    return notASearch("the exit branch uses the loop element `" + element->getNameAsString() + "`, which a search does not bind to a witness");
  if (structuredDepth_ > 0)
    return notASearch("it sits inside a fold body, where the exit cannot branch");

  materialiseAll(loc);
  Value sequence = expression(loop->getRangeInit());
  if (!sequence.valid() || !sequence.type.isSeq() || !sequence.type.element)
    return notASearch("the range is not a tracked sequence");
  VVType elementType =
      types_.map(declared.getNonReferenceType().getUnqualifiedType()).type;
  if (elementType.text != sequence.type.element->text)
    return notASearch("the loop variable type does not match the sequence element");

  // The predicate runs once per element inside the region; nothing else of the
  // body belongs to it.
  const llvm::DenseMap<const VarDecl *, Value> entry = env_;
  std::string found = emitter_->openValueRegion(
      "vv.any " + sequence.ssa + " {binder = " + mlirString(element->getName()) +
      "} : " + sequence.type.text);
  std::string elementName = emitter_->fresh();
  emitter_->op("^bb0(" + elementName + ": " + elementType.text + "):");
  pushScope();
  ++structuredDepth_;
  bind(element, Value{elementName, elementType});
  Value predicate = asBool(expression(exitIf->getCond()),
                           locOfExpr(exitIf->getCond()), "search condition");
  emitter_->op("vv.yield " + predicate.ssa + " : i1 " + loc.mlir());
  --structuredDepth_;
  popScope();
  emitter_->closeRegion(loc);
  env_ = entry;

  // What the source does on the exit branch belongs to the path that takes it;
  // the path that finds nothing continues after the loop with nothing changed.
  std::string foundLabel = emitter_->label("found");
  std::string nextLabel = emitter_->label("next");
  emitter_->op("cf.cond_br " + found + ", " + foundLabel + ", " + nextLabel + " " +
               loc.mlir());
  emitter_->terminate();
  emitter_->beginBlock(foundLabel, {});
  pushScope();
  statement(exitIf->getThen());
  popScope();
  if (!emitter_->terminated()) {
    emitter_->op("cf.br " + nextLabel + " " + loc.mlir());
    emitter_->terminate();
  }
  env_ = entry;
  emitter_->beginBlock(nextLabel, {});
  return true;
}

void Lowerer::lowerRangeFor(CXXForRangeStmt *loop) {
  Loc loc = locOfStmt(loop);
  auto notAFold = [&](const std::string &why) {
    lowerUnsupported(loop, "range-based `for` loop that is not a fold: " + why);
  };
  const VarDecl *element = loop->getLoopVariable();
  if (!element || !loop->getBody() || !loop->getRangeInit()) {
    notAFold("it has no loop variable or range");
    return;
  }
  QualType declared = element->getType();
  if (const auto *reference = declared->getAs<ReferenceType>())
    if (reference->isLValueReferenceType() &&
        !reference->getPointeeType().isConstQualified()) {
      notAFold("the loop variable is a mutable reference");
      return;
    }
  if (lowerSearchLoop(loop, element, declared))
    return;
  FoldShape shape;
  shape.TraverseStmt(loop->getBody());
  if (!shape.ok) {
    notAFold(shape.why);
    return;
  }
  materialiseAll(loc);
  std::vector<const VarDecl *> carried = assignedVars(loop->getBody());
  if (carried.size() != 1) {
    notAFold(carried.empty() ? std::string("it carries no value")
                             : "it carries " + std::to_string(carried.size()) + " values");
    return;
  }
  const VarDecl *accumulator = carried[0];
  Value initial = lookup(accumulator);
  if (!initial.valid() || !initial.type.isAnalysable()) {
    notAFold("the carried value is not a tracked value");
    return;
  }
  Value sequence = expression(loop->getRangeInit());
  if (!sequence.valid() || !sequence.type.isSeq() || !sequence.type.element) {
    notAFold("the range is not a tracked sequence");
    return;
  }
  VVType elementType =
      types_.map(declared.getNonReferenceType().getUnqualifiedType()).type;
  if (elementType.text != sequence.type.element->text) {
    notAFold("the loop variable type does not match the sequence element");
    return;
  }

  const llvm::DenseMap<const VarDecl *, Value> entry = env_;
  std::string result = emitter_->openValueRegion(
      "vv.fold " + sequence.ssa + ", " + initial.ssa + " {binder = " +
      mlirString(element->getName()) + "} : " + sequence.type.text + ", " +
      initial.type.text + " -> " + initial.type.text);
  std::string elementName = emitter_->fresh();
  std::string accumulatorName = emitter_->fresh();
  emitter_->op("^bb0(" + elementName + ": " + elementType.text + ", " +
               accumulatorName + ": " + initial.type.text + "):");
  pushScope();
  ++structuredDepth_;
  bind(element, Value{elementName, elementType});
  bind(accumulator, Value{accumulatorName, initial.type});
  statement(loop->getBody());
  Value next = lookup(accumulator);
  emitter_->op("vv.yield " + next.ssa + " : " + initial.type.text + " " + loc.mlir());
  --structuredDepth_;
  popScope();
  emitter_->closeRegion(loc);
  env_ = entry;
  bind(accumulator, Value{result, initial.type});
}

void Lowerer::lowerBreak(BreakStmt *statement) {
  Loc loc = locOfStmt(statement);
  if (breakTargets_.empty()) {
    lowerUnsupported(statement, "`break` outside a modelled construct");
    return;
  }
  const BreakTarget &target = breakTargets_.back();
  emitter_->op("cf.br " + target.label + branchOperands(target.merged) + " " +
               loc.mlir());
  emitter_->terminate();
}

void Lowerer::lowerSwitch(SwitchStmt *statement) {
  Loc loc = locOfStmt(statement);
  if (statement->getInit() || statement->getConditionVariableDeclStmt()) {
    lowerUnsupported(statement, "`switch` with an initialiser or condition variable");
    return;
  }
  if (statement->getConditionVariable()) {
    lowerUnsupported(statement, "`switch` with a condition variable");
    return;
  }

  materialiseAll(loc);
  Value condition = expression(statement->getCond());
  if (!condition.valid() || !condition.type.isInt()) {
    lowerUnsupported(statement, "`switch` on a value the core does not model");
    return;
  }

  // The body is a flat sequence of labels and statements: `case A: case B: s;`
  // nests the labels in the AST, and every statement belongs to the label group
  // that precedes it.
  struct Group {
    bool hasDefault = false;
    std::vector<long long> values;
    std::vector<Stmt *> statements;
  };
  std::vector<Group> groups;
  Group *current = nullptr;
  std::vector<Stmt *> items;
  if (auto *body = dyn_cast_or_null<CompoundStmt>(statement->getBody())) {
    for (Stmt *child : body->body())
      items.push_back(child);
  } else if (statement->getBody()) {
    items.push_back(statement->getBody());
  }

  for (Stmt *item : items) {
    if (auto *label = dyn_cast<SwitchCase>(item)) {
      groups.emplace_back();
      current = &groups.back();
      Stmt *cursor = label;
      while (auto *nested = dyn_cast<SwitchCase>(cursor)) {
        if (auto *caseLabel = dyn_cast<CaseStmt>(nested)) {
          if (caseLabel->getRHS()) {
            lowerUnsupported(statement, "`case` with a range");
            return;
          }
          Expr::EvalResult value;
          if (!caseLabel->getLHS()->EvaluateAsInt(value, context_)) {
            lowerUnsupported(statement, "`case` label that is not an integer constant");
            return;
          }
          current->values.push_back(value.Val.getInt().getSExtValue());
        } else {
          if (current->hasDefault) {
            lowerUnsupported(statement, "`switch` with two `default` labels");
            return;
          }
          current->hasDefault = true;
        }
        cursor = nested->getSubStmt();
      }
      if (cursor)
        current->statements.push_back(cursor);
      continue;
    }
    if (!current) {
      // Statements before the first label are only reachable by fall-through;
      // keeping them in their own group is the honest reading.
      groups.emplace_back();
      current = &groups.back();
    }
    current->statements.push_back(item);
  }

  // Every variable any group may assign is a join parameter, because a group is
  // entered either from the dispatch chain or by falling through from the
  // previous group.
  std::vector<const VarDecl *> merged;
  size_t defaultGroup = groups.size();
  for (size_t index = 0; index < groups.size(); ++index) {
    if (groups[index].hasDefault)
      defaultGroup = index;
    for (const VarDecl *variable : assignedVarsIn(groups[index].statements))
      if (!llvm::is_contained(merged, variable))
        merged.push_back(variable);
  }

  const llvm::DenseMap<const VarDecl *, Value> entry = env_;
  std::string joinLabel = emitter_->label("join");
  std::vector<std::string> groupLabels;
  for (size_t index = 0; index < groups.size(); ++index)
    groupLabels.push_back(emitter_->label("case"));
  std::string fallback = defaultGroup < groups.size() ? groupLabels[defaultGroup]
                                                      : joinLabel;

  // Dispatch: one comparison per label, chained; the last one falls back to the
  // `default` group (or past the switch, which is what C++ does without one).
  std::vector<std::pair<long long, size_t>> dispatch;
  for (size_t index = 0; index < groups.size(); ++index)
    for (long long value : groups[index].values)
      dispatch.emplace_back(value, index);

  auto bindMerged = [&](const std::vector<std::pair<std::string, std::string>> &args) {
    env_ = entry;
    for (size_t index = 0; index < merged.size(); ++index) {
      auto found = entry.find(merged[index]);
      bind(merged[index], Value{args[index].first, found->second.type});
    }
  };

  if (dispatch.empty()) {
    emitter_->op("cf.br " + fallback + branchOperands(merged) + " " + loc.mlir());
    emitter_->terminate();
  } else {
    for (size_t index = 0; index < dispatch.size(); ++index) {
      Value labelValue = intConstant(dispatch[index].first, loc);
      Value match = compareValues(condition, labelValue, "eq", loc);
      bool last = index + 1 == dispatch.size();
      std::string next = last ? fallback : emitter_->label("next");
      auto nextArguments = mergedArguments(merged, entry);
      std::string nextOperands = branchOperands(merged);
      emitter_->op("cf.cond_br " + match.ssa + ", " +
                   groupLabels[dispatch[index].second] + nextOperands + ", " +
                   next + nextOperands + " " + loc.mlir());
      emitter_->terminate();
      if (last)
        break;
      emitter_->beginBlock(next, nextArguments);
      popScope();
      pushScope();
      bindMerged(nextArguments);
    }
  }

  // One block per label group.  Falling out of a group without `break` enters
  // the next group, which is C++ fall-through.
  for (size_t index = 0; index < groups.size(); ++index) {
    auto arguments = mergedArguments(merged, entry);
    emitter_->beginBlock(groupLabels[index], arguments);
    pushScope();
    bindMerged(arguments);
    breakTargets_.push_back(BreakTarget{joinLabel, merged});
    for (Stmt *groupStatement : groups[index].statements) {
      if (emitter_->terminated())
        break;
      this->statement(groupStatement);
    }
    breakTargets_.pop_back();
    popScope();
    if (!emitter_->terminated()) {
      std::string target = index + 1 < groups.size() ? groupLabels[index + 1]
                                                     : joinLabel;
      emitter_->op("cf.br " + target + branchOperands(merged) + " " + loc.mlir());
      emitter_->terminate();
    }
  }

  auto joinArguments = mergedArguments(merged, entry);
  emitter_->beginBlock(joinLabel, joinArguments);
  bindMerged(joinArguments);
}

void Lowerer::emitGapAndRebind(Loc loc, llvm::StringRef what,
                               const std::vector<const VarDecl *> &variables) {
  if (variables.empty()) {
    emitter_->ssa("vv.unsupported {what = " + mlirString(what) +
                  "} : !vv.unknown " + loc.mlir());
    return;
  }
  std::string types;
  std::string what_text = mlirString(what);
  for (size_t index = 0; index < variables.size(); ++index) {
    if (index != 0)
      types += ", ";
    types += lookup(variables[index]).type.text;
  }
  std::vector<std::string> names = emitter_->results(
      "vv.unsupported {what = " + what_text + "} : " + types + " " + loc.mlir(),
      variables.size());
  for (size_t index = 0; index < variables.size(); ++index) {
    Value rebound{names[index], env_[variables[index]].type};
    bind(variables[index], std::move(rebound));
  }
}

void Lowerer::lowerUnsupported(Stmt *current, llvm::StringRef what) {
  Loc loc = locOfStmt(current);
  recordGap(loc, what);
  emitGapAndRebind(loc, what, assignedVars(current));
}

//===----------------------------------------------------------------------===//
// Expressions
//===----------------------------------------------------------------------===//

Value Lowerer::expression(Expr *current) {
  if (!current)
    return Value();
  Loc loc = locOfExpr(current);

  if (auto *integer = dyn_cast<IntegerLiteral>(current)) {
    llvm::SmallString<32> text;
    integer->getValue().toString(text, /*Radix=*/10, /*Signed=*/true);
    return integerConstant(text.str(), loc);
  }
  if (auto *character = dyn_cast<CharacterLiteral>(current))
    return integerConstant(std::to_string(character->getValue()), loc);
  if (auto *boolean = dyn_cast<CXXBoolLiteralExpr>(current))
    return boolConstant(boolean->getValue(), loc);
  if (auto *string = dyn_cast<StringLiteral>(current))
    return stringConstant(string->getString(), loc);
  if (auto *reference = dyn_cast<DeclRefExpr>(current))
    return declReference(reference, loc);
  if (auto *member = dyn_cast<MemberExpr>(current))
    return memberReference(member, loc);
  if (auto *operatorExpression = dyn_cast<CXXOperatorCallExpr>(current))
    return operatorCall(operatorExpression, loc);
  if (auto *methodCall = dyn_cast<CXXMemberCallExpr>(current))
    return memberCall(methodCall, loc);
  if (auto *functionCall = dyn_cast<CallExpr>(current))
    return call(functionCall, loc);
  if (auto *binaryExpression = dyn_cast<BinaryOperator>(current))
    return binary(binaryExpression, loc);
  if (auto *unaryExpression = dyn_cast<UnaryOperator>(current))
    return unary(unaryExpression, loc);
  if (auto *conditionalExpression = dyn_cast<ConditionalOperator>(current))
    return conditional(conditionalExpression, loc);
  if (auto *constructExpression = dyn_cast<CXXConstructExpr>(current))
    return construct(constructExpression, types_.map(current->getType()).type, loc);
  if (auto *functionalCast = dyn_cast<CXXFunctionalCastExpr>(current))
    return construct(functionalCast->getSubExpr(),
                     types_.map(current->getType()).type, loc);
  if (auto *initList = dyn_cast<InitListExpr>(current))
    return construct(initList, types_.map(current->getType()).type, loc);
  if (auto *implicit = dyn_cast<ImplicitCastExpr>(current)) {
    Value inner = expression(implicit->getSubExpr());
    const VVType target = types_.map(current->getType()).type;
    switch (implicit->getCastKind()) {
    case CK_LValueToRValue:
    case CK_NoOp:
    case CK_DerivedToBase:
    case CK_UncheckedDerivedToBase:
    case CK_ArrayToPointerDecay:
    case CK_FunctionToPointerDecay:
      return inner;
    case CK_IntegralCast:
    case CK_IntegralToBoolean:
    case CK_BooleanToSignedIntegral:
      return coerce(std::move(inner), target, loc, "implicit conversion");
    default:
      return coerce(std::move(inner), target, loc, "implicit conversion");
    }
  }
  if (auto *staticCast = dyn_cast<CXXStaticCastExpr>(current)) {
    Value inner = expression(staticCast->getSubExpr());
    return coerce(std::move(inner), types_.map(current->getType()).type, loc,
                  "static_cast");
  }
  if (auto *castExpression = dyn_cast<CStyleCastExpr>(current)) {
    Value inner = expression(castExpression->getSubExpr());
    return coerce(std::move(inner), types_.map(current->getType()).type, loc,
                  "C-style cast");
  }
  if (auto *cleanups = dyn_cast<ExprWithCleanups>(current))
    return expression(cleanups->getSubExpr());
  if (auto *temporary = dyn_cast<CXXBindTemporaryExpr>(current))
    return expression(temporary->getSubExpr());
  if (auto *materialised = dyn_cast<MaterializeTemporaryExpr>(current))
    return expression(materialised->getSubExpr());
  if (auto *parens = dyn_cast<ParenExpr>(current))
    return expression(parens->getSubExpr());
  if (auto *constant = dyn_cast<ConstantExpr>(current))
    return expression(constant->getSubExpr());
  if (auto *defaultArgument = dyn_cast<CXXDefaultArgExpr>(current))
    return expression(defaultArgument->getExpr());
  if (auto *throwExpression = dyn_cast<CXXThrowExpr>(current)) {
    recordGap(loc, "`throw` expression");
    emitter_->ssa("vv.unsupported {what = \"throw expression\"} : !vv.unknown " +
                  loc.mlir());
    return Value();
  }
  if (auto *newExpression = dyn_cast<CXXNewExpr>(current))
    return gapValue(VVType::unknownType(), loc, "`new` expression");
  if (isa<CXXDeleteExpr>(current)) {
    recordGap(loc, "`delete` expression");
    emitter_->ssa("vv.unsupported {what = \"delete expression\"} : !vv.unknown " +
                  loc.mlir());
    return Value();
  }
  if (auto *thisExpression = dyn_cast<CXXThisExpr>(current))
    return gapValue(VVType::unknownType(), loc, "`this` expression");
  if (isa<LambdaExpr>(current))
    return gapValue(types_.map(current->getType()).type, loc, "lambda expression");
  if (isa<UnaryExprOrTypeTraitExpr>(current)) {
    recordGap(loc, "`sizeof`/`alignof` expression");
    return gapValue(VVType::intType(64, true), loc, "`sizeof`/`alignof` expression");
  }
  return gapValue(types_.map(current->getType()).type, loc,
                  std::string(current->getStmtClassName()) +
                      " outside the analysed slice");
}

Value Lowerer::declReference(DeclRefExpr *reference, Loc loc) {
  if (const auto *variable = dyn_cast<VarDecl>(reference->getDecl())) {
    Value value = readValue(variable, loc);
    if (value.valid())
      return value;
    return gapValue(types_.map(reference->getType()).type, loc,
                    "`" + variable->getNameAsString() +
                        "` is not a local whose value is being tracked");
  }
  if (const auto *enumerator = dyn_cast<EnumConstantDecl>(reference->getDecl())) {
    llvm::SmallString<32> text;
    enumerator->getInitVal().toString(text, /*Radix=*/10, /*Signed=*/true);
    std::string name = emitter_->ssa("vv.int.const " + text.str().str() + " " +
                                     loc.mlir());
    return Value{name, types_.map(reference->getType()).type};
  }
  if (const auto *function = dyn_cast<FunctionDecl>(reference->getDecl())) {
    // A function used as a value is a function pointer: the identity is kept as
    // an opaque symbol but nothing is known about it.
    return gapValue(VVType::opaqueType(function->getName()),
                    loc, "reference to function `" +
                             function->getNameAsString() + "` as a value");
  }
  return gapValue(types_.map(reference->getType()).type, loc,
                  "reference outside the analysed slice");
}

Value Lowerer::memberReference(MemberExpr *member, Loc loc) {
  if (member->isArrow())
    return gapValue(types_.map(member->getType()).type, loc,
                    "pointer member access");
  // A record that is being built field by field: reading a field that has been
  // written uses that value; reading one that has not materialises the record
  // and reports the missing field.
  if (auto *reference = dyn_cast<DeclRefExpr>(peel(member->getBase()))) {
    if (const auto *variable = dyn_cast<VarDecl>(reference->getDecl())) {
      auto pending = pending_.find(variable);
      if (pending != pending_.end()) {
        auto found = pending->second.fields.find(
            dyn_cast<FieldDecl>(member->getMemberDecl())
                ? dyn_cast<FieldDecl>(member->getMemberDecl())->getNameAsString()
                : std::string());
        if (found != pending->second.fields.end())
          return found->second;
        (void)materialise(variable, loc);
      }
    }
  }
  Value base = expression(member->getBase());
  const auto *field = dyn_cast<FieldDecl>(member->getMemberDecl());
  if (!field)
    return gapValue(types_.map(member->getType()).type, loc,
                    "member access that is not a record field");
  if (!base.valid() || !base.type.isRecord())
    return gapValue(types_.map(member->getType()).type, loc,
                    "field access on " + base.type.text);
  const VVType *fieldType = base.type.fieldType(field->getName());
  if (!fieldType) {
    const VVType wanted = types_.map(member->getType()).type;
    return gapValue(wanted, loc,
                    "field `" + field->getNameAsString() + "` is not part of " +
                        base.type.text);
  }
  const std::string key =
      "field " + base.ssa + " " + field->getNameAsString() + " " + fieldType->text;
  Value hit;
  if (cached(key, &hit))
    return hit;
  std::string name = emitter_->ssa("vv.field " + base.ssa + " {field = " +
                                   mlirString(field->getName()) + "} : " +
                                   base.type.text + " -> " + fieldType->text + " " +
                                   loc.mlir());
  Value value{name, *fieldType};
  remember(key, value);
  return value;
}

Value Lowerer::binary(BinaryOperator *expression_, Loc loc) {
  const BinaryOperator::Opcode opcode = expression_->getOpcode();
  if (opcode == BO_Assign) {
    Value value = this->expression(expression_->getRHS());
    return assignment(expression_->getLHS(), std::move(value),
                      locOf(expression_->getOperatorLoc()));
  }
  Loc operatorLoc = locOf(expression_->getOperatorLoc());
  switch (opcode) {
  case BO_Add:
  case BO_Sub:
  case BO_Mul:
  case BO_Div:
  case BO_Rem:
    return arithmetic(opcode, expression_->getLHS(), expression_->getRHS(),
                      operatorLoc);
  case BO_LT:
  case BO_GT:
  case BO_LE:
  case BO_GE:
  case BO_EQ:
  case BO_NE:
    return comparison(opcode, expression_->getLHS(), expression_->getRHS(),
                      operatorLoc);
  case BO_LAnd:
  case BO_LOr:
    return logical(expression_, operatorLoc);
  case BO_Comma: {
    (void)this->expression(expression_->getLHS());
    return this->expression(expression_->getRHS());
  }
  default:
    break;
  }
  // Compound assignment (`+=`, `-=`, ...) desugars into the arithmetic
  // operation plus the plain assignment, which keeps the source value and the
  // overflow obligation identical to the explicit form.
  if (auto *compound = dyn_cast<CompoundAssignOperator>(expression_)) {
    BinaryOperator::Opcode arithmeticOpcode = arithmeticOfAssignment(opcode);
    Value right = this->expression(compound->getRHS());
    Value left = this->expression(compound->getLHS());
    Value combined;
    switch (arithmeticOpcode) {
    case BO_Add:
    case BO_Sub:
    case BO_Mul:
    case BO_Div:
    case BO_Rem: {
      if (left.type.isInt() && right.type.isInt()) {
        Value condition = overflowCondition(arithmeticOpcode, left, right,
                                            left.type, operatorLoc);
        if (arithmeticOpcode == BO_Div || arithmeticOpcode == BO_Rem)
          condition = divisionCondition(left, right, left.type, operatorLoc);
        if (arithmeticOpcode == BO_Mul)
          recordGap(operatorLoc,
                    "signed-overflow domain of compound multiplication is not "
                    "modelled");
        emitDomainObligation(condition, operatorLoc,
                             (arithmeticOpcode == BO_Add
                                  ? "signed addition stays in range"
                                  : arithmeticOpcode == BO_Sub
                                        ? "signed subtraction stays in range"
                                        : arithmeticOpcode == BO_Mul
                                              ? "signed multiplication stays in "
                                                "range"
                                              : "divisor is non-zero and the "
                                                "quotient stays in range"));
        const char *mnemonic = arithmeticOpcode == BO_Add
                                   ? "add"
                                   : arithmeticOpcode == BO_Sub
                                         ? "sub"
                                         : arithmeticOpcode == BO_Mul ? "mul"
                                         : arithmeticOpcode == BO_Div ? "div"
                                                                      : "rem";
        combined = integerBinary(mnemonic, left, right, operatorLoc);
      }
    } break;
    default:
      break;
    }
    if (!combined.valid())
      return gapValue(types_.map(expression_->getType()).type, operatorLoc,
                      "compound assignment outside the analysed slice");
    return assignment(expression_->getLHS(), std::move(combined), operatorLoc);
  }
  return gapValue(types_.map(expression_->getType()).type, operatorLoc,
                  "operator outside the analysed slice");
}

Value Lowerer::arithmetic(BinaryOperator::Opcode opcode, Expr *lhs, Expr *rhs,
                          Loc loc) {
  Value left = expression(lhs);
  Value right = expression(rhs);
  if (!left.valid() || !right.valid())
    return gapValue(types_.map(lhs ? lhs->getType() : QualType()).type, loc,
                    "arithmetic on a missing value");
  if (!left.type.isInt() || !right.type.isInt())
    return gapValue(left.type, loc, "arithmetic on " + left.type.text + " and " +
                                        right.type.text);

  const std::string expression = sourceTextOf(SourceRange(
      lhs->getBeginLoc(), rhs->getEndLoc()));
  const VVType operationType = arithmeticType(left, right);
  const std::string bounds = describeBounds(operationType);
  if (opcode == BO_Mul) {
    // Multiplication's overflow domain is not expressed by the core yet; the
    // gap keeps the analyser from silently assuming it away.
    recordGap(loc, "signed-overflow domain of `" + expression +
                       "` is not modelled");
    emitter_->ssa("vv.unsupported {what = \"signed-overflow domain of "
                  "multiplication is not modelled\"} : !vv.unknown " +
                  loc.mlir());
  } else if (opcode == BO_Div || opcode == BO_Rem) {
    if (operationType.bits != 0)
      emitDomainObligation(divisionCondition(left, right, operationType, loc), loc,
                           "`" + expression + "` needs a non-zero divisor and a "
                           "quotient within " + bounds);
  } else if (operationType.bits != 0) {
    emitDomainObligation(
        overflowCondition(opcode, left, right, operationType, loc), loc,
        "`" + expression + "` stays within " + bounds);
  }

  const char *mnemonic = opcode == BO_Add   ? "add"
                         : opcode == BO_Sub ? "sub"
                         : opcode == BO_Mul ? "mul"
                         : opcode == BO_Div ? "div"
                                            : "rem";
  return integerBinary(mnemonic, left, right, loc);
}

Value Lowerer::comparison(BinaryOperator::Opcode opcode, Expr *lhs, Expr *rhs,
                          Loc loc) {
  Value left = expression(lhs);
  Value right = expression(rhs);
  if (!left.valid() || !right.valid())
    return gapValue(VVType::boolType(), loc, "comparison with a missing value");

  llvm::StringRef predicate;
  bool ordering = true;
  switch (opcode) {
  case BO_EQ:
    predicate = "eq";
    ordering = false;
    break;
  case BO_NE:
    predicate = "ne";
    ordering = false;
    break;
  case BO_LT:
    predicate = "slt";
    break;
  case BO_LE:
    predicate = "sle";
    break;
  case BO_GT:
    predicate = "sgt";
    break;
  case BO_GE:
    predicate = "sge";
    break;
  default:
    return gapValue(VVType::boolType(), loc, "comparison outside the slice");
  }

  if (left.type.isInt() && right.type.isInt())
    return compareValues(left, right, predicate, loc);
  if (!ordering && left.type.text == right.type.text &&
      (left.type.isString() || left.type.isBool()))
    return compareValues(left, right, predicate, loc);
  return gapValue(VVType::boolType(), loc,
                  "comparison of " + left.type.text + " and " + right.type.text);
}

Value Lowerer::logical(BinaryOperator *expression_, Loc loc) {
  const bool isAnd = expression_->getOpcode() == BO_LAnd;
  Value left = asBool(this->expression(expression_->getLHS()),
                      locOfExpr(expression_->getLHS()), "left operand");
  // Short-circuiting is part of the semantics: the right-hand side only runs on
  // the path that evaluates it in C++.  The constant sits on the side where the
  // source stops evaluating:
  //   `a && b`  is  `a ? b : false`
  //   `a || b`  is  `a ? true : b`
  // Getting the sides the wrong way round turns `||` into `!a || b`, a wrong
  // verdict produced by the frontend rather than by a checker.
  std::string result = emitter_->openValueRegion(
      "scf.if " + left.ssa + " -> (i1)");
  {
    auto yieldRight = [&]() {
      pushScope();
      Value right = asBool(this->expression(expression_->getRHS()),
                           locOfExpr(expression_->getRHS()), "right operand");
      popScope();
      emitter_->op("scf.yield " + right.ssa + " : i1 " + loc.mlir());
    };
    auto yieldConstant = [&](bool value) {
      Value constant = boolConstant(value, loc);
      emitter_->op("scf.yield " + constant.ssa + " : i1 " + loc.mlir());
    };
    if (isAnd) {
      yieldRight();
      emitter_->openElse();
      yieldConstant(false);
    } else {
      yieldConstant(true);
      emitter_->openElse();
      yieldRight();
    }
    emitter_->closeRegion(loc);
  }
  return Value{result, VVType::boolType()};
}

Value Lowerer::unary(UnaryOperator *expression_, Loc loc) {
  Loc operatorLoc = locOf(expression_->getOperatorLoc());
  Value operand = expression(expression_->getSubExpr());
  if (!operand.valid())
    return gapValue(types_.map(expression_->getType()).type, operatorLoc,
                    "unary operator on a missing value");
  switch (expression_->getOpcode()) {
  case UO_Plus:
    return operand;
  case UO_Minus: {
    if (const auto *literal = dyn_cast<IntegerLiteral>(peel(expression_->getSubExpr()))) {
      // `-1` is a constant, not an operation on a value: nothing can overflow.
      llvm::SmallString<32> text;
      literal->getValue().toString(text, /*Radix=*/10, /*Signed=*/true);
      std::string folded = "-" + text.str().str();
      std::string name = emitter_->ssa("vv.int.const " + folded + " " +
                                       operatorLoc.mlir());
      return Value{name, types_.map(expression_->getType()).type};
    }
    if (!operand.type.isInt())
      return gapValue(operand.type, operatorLoc, "negation of " + operand.type.text);
    if (operand.type.bits != 0)
      emitDomainObligation(negationCondition(operand, operand.type, operatorLoc),
                           operatorLoc,
                         "`-" + sourceTextOf(expression_->getSubExpr()->getSourceRange()) +
                             "` stays within " + describeBounds(operand.type));
    Value zero = intConstant(0, operatorLoc);
    return integerBinary("sub", zero, operand, operatorLoc);
  }
  case UO_LNot:
    return boolNot(asBool(std::move(operand), operatorLoc, "`!` operand"),
                   operatorLoc);
  default:
    return gapValue(operand.type, operatorLoc,
                    "unary operator outside the analysed slice");
  }
}

Value Lowerer::conditional(ConditionalOperator *conditionalExpression, Loc loc) {
  Value condition = asBool(expression(conditionalExpression->getCond()),
                           locOfExpr(conditionalExpression->getCond()),
                           "`?:` condition");
  MappedType mapped = types_.map(conditionalExpression->getType());
  std::string result = emitter_->openValueRegion(
      "scf.if " + condition.ssa + " -> (" + mapped.type.text + ")");
  {
    pushScope();
    Value whenTrue = coerce(expression(conditionalExpression->getTrueExpr()),
                            mapped.type, loc, "`?:` branch");
    popScope();
    emitter_->op("scf.yield " + whenTrue.ssa + " : " + mapped.type.text + " " +
                 loc.mlir());
    emitter_->openElse();
    pushScope();
    Value whenFalse = coerce(expression(conditionalExpression->getFalseExpr()),
                             mapped.type, loc, "`?:` branch");
    popScope();
    emitter_->op("scf.yield " + whenFalse.ssa + " : " + mapped.type.text + " " +
                 loc.mlir());
    emitter_->closeRegion(loc);
  }
  return Value{result, mapped.type};
}

Value Lowerer::operatorCall(CXXOperatorCallExpr *call, Loc loc) {
  const FunctionDecl *callee = call->getDirectCallee();
  std::string name = callee ? callee->getNameAsString() : "";
  Loc operatorLoc = locOf(call->getOperatorLoc());
  if (call->getNumArgs() != 2 || !llvm::StringRef(name).starts_with("operator"))
    return opaqueCall(callee, call, loc);

  llvm::StringRef symbol = llvm::StringRef(name).drop_front(8);
  llvm::StringRef predicate;
  if (symbol == "==")
    predicate = "eq";
  else if (symbol == "!=")
    predicate = "ne";
  else if (symbol == "<")
    predicate = "slt";
  else if (symbol == "<=")
    predicate = "sle";
  else if (symbol == ">")
    predicate = "sgt";
  else if (symbol == ">=")
    predicate = "sge";

  Value left = expression(call->getArg(0));
  Value right = expression(call->getArg(1));
  if (!predicate.empty()) {
    // `status == "active"` goes through `operator==(const string&, const char*)`:
    // the literal is a string in the shared IR even though C++ sees a pointer.
    auto literalOf = [this, operatorLoc](Value &value, Expr *expression) {
      if (value.valid() && value.type.isString())
        return;
      Expr *current = expression;
      while (current) {
        if (auto *implicit = dyn_cast<ImplicitCastExpr>(current)) {
          current = implicit->getSubExpr();
          continue;
        }
        if (auto *materialised = dyn_cast<MaterializeTemporaryExpr>(current)) {
          current = materialised->getSubExpr();
          continue;
        }
        break;
      }
      const auto *literal = dyn_cast_or_null<StringLiteral>(current);
      if (!literal)
        return;
      value = stringConstant(literal->getString(), operatorLoc);
    };
    literalOf(left, const_cast<Expr *>(call->getArg(0)));
    literalOf(right, const_cast<Expr *>(call->getArg(1)));
    if (left.valid() && right.valid() && left.type.text == right.type.text &&
        (left.type.isInt() ||
         (left.type.isString() && (predicate == "eq" || predicate == "ne"))))
      return compareValues(left, right, predicate, operatorLoc);
    return gapValue(VVType::boolType(), operatorLoc,
                    "comparison operator outside the analysed slice");
  }
  if (symbol == "+") {
    // `std::string a = x + y;`: a string plus a string, or a string plus the
    // literal C++ decays into `const char *`.  Anything else is a gap.
    auto stringOperand = [this, operatorLoc](Value &value, Expr *operand) {
      if (value.valid() && value.type.isString())
        return;
      Expr *stripped = peel(operand);
      while (auto *implicit = dyn_cast_or_null<ImplicitCastExpr>(stripped))
        stripped = peel(implicit->getSubExpr());
      if (const auto *literal = dyn_cast_or_null<StringLiteral>(stripped))
        value = stringConstant(literal->getString(), operatorLoc);
    };
    stringOperand(left, const_cast<Expr *>(call->getArg(0)));
    stringOperand(right, const_cast<Expr *>(call->getArg(1)));
    if (left.valid() && right.valid() && left.type.isString() &&
        right.type.isString()) {
      const std::string key = "concat " + left.ssa + " " + right.ssa;
      Value hit;
      if (cached(key, &hit))
        return hit;
      Value value{emitter_->ssa("vv.string.concat " + left.ssa + ", " +
                                right.ssa + " : !vv.string, !vv.string -> " +
                                "!vv.string " + operatorLoc.mlir()),
                  VVType::stringType()};
      remember(key, value);
      return value;
    }
    if (left.valid() && right.valid() &&
        (left.type.isString() || right.type.isString()))
      return gapValue(VVType::stringType(), operatorLoc,
                      "concatenation of " + left.type.text + " and " +
                          right.type.text + " is not modelled");
  }
  if (symbol == "-" || symbol == "*" || symbol == "/" || symbol == "%") {
    if (left.valid() && right.valid() && left.type.isInt() && right.type.isInt()) {
      BinaryOperator::Opcode opcode = symbol == "+"   ? BO_Add
                                      : symbol == "-" ? BO_Sub
                                      : symbol == "*" ? BO_Mul
                                      : symbol == "/" ? BO_Div
                                                      : BO_Rem;
      if (opcode == BO_Mul)
        recordGap(operatorLoc,
                  "signed-overflow domain of multiplication is not modelled");
      else
        emitDomainObligation(
            opcode == BO_Div || opcode == BO_Rem
                ? divisionCondition(left, right, left.type, operatorLoc)
                : overflowCondition(opcode, left, right, left.type, operatorLoc),
            operatorLoc,
            opcode == BO_Add ? "signed addition stays in range"
                             : opcode == BO_Sub ? "signed subtraction stays in range"
                                                : "divisor is non-zero and the "
                                                  "quotient stays in range");
      return integerBinary(opcode == BO_Add   ? "add"
                           : opcode == BO_Sub ? "sub"
                           : opcode == BO_Mul ? "mul"
                           : opcode == BO_Div ? "div"
                                              : "rem",
                           left, right, operatorLoc);
    }
  }
  return opaqueCall(callee, call, loc);
}

Value Lowerer::construct(Expr *source, const VVType &record, Loc loc) {
  // A functional cast (`std::string("x")`) and the temporary it binds arrive as
  // wrappers around the constructor, so look through them before deciding.
  source = peel(source);
  if (record.isString()) {
    // `std::string s = "active";` is a construction in C++ but a literal in the
    // shared IR: the value is immutable either way.
    const auto *construct_ = dyn_cast<CXXConstructExpr>(source);
    // `std::string()` is the empty string.
    if (construct_ && construct_->getNumArgs() == 0)
      return stringConstant("", loc);
    // A copy or move of a string value is that value.
    if (construct_ && construct_->getConstructor() &&
        construct_->getConstructor()->isCopyOrMoveConstructor() &&
        construct_->getNumArgs() == 1)
      return coerce(expression(const_cast<Expr *>(construct_->getArg(0))), record,
                    loc, "string copy");
    // The library constructor has defaulted trailing arguments (the allocator),
    // so only the first argument carries the value.
    Expr *first = construct_ && construct_->getNumArgs() >= 1
                      ? const_cast<Expr *>(construct_->getArg(0))
                      : source;
    Expr *stripped = peel(first);
    while (auto *implicit = dyn_cast_or_null<ImplicitCastExpr>(stripped))
      stripped = peel(implicit->getSubExpr());
    if (const auto *literal = dyn_cast_or_null<StringLiteral>(stripped))
      return stringConstant(literal->getString(), loc);
    return gapValue(record, loc, "string construction from a non-literal");
  }
  if (!record.isRecord())
    return gapValue(record, loc, "construction of " + record.text);
  const auto *construct_ = dyn_cast<CXXConstructExpr>(source);
  // Copy and move construction produce the same value: the record is a value
  // in this model, so `Account copy = account;` is `account`.
  if (construct_ && construct_->getConstructor() &&
      construct_->getConstructor()->isCopyOrMoveConstructor() &&
      construct_->getNumArgs() == 1)
    return coerce(expression(const_cast<Expr *>(construct_->getArg(0))), record,
                  loc, "copy construction");
  const auto *initList = dyn_cast<InitListExpr>(source);
  std::vector<Expr *> initialisers;
  if (initList) {
    for (Expr *initialiser : initList->inits())
      initialisers.push_back(initialiser);
  } else if (construct_) {
    for (const Expr *initialiser : construct_->arguments())
      initialisers.push_back(const_cast<Expr *>(initialiser));
  } else if (source) {
    initialisers.push_back(source);
  }

  if (initialisers.size() != record.fields.size())
    return gapValue(record, loc,
                    "construction of " + record.text + " with " +
                        std::to_string(initialisers.size()) + " values for " +
                        std::to_string(record.fields.size()) + " fields");

  std::vector<Value> values;
  std::string fields;
  for (size_t index = 0; index < initialisers.size(); ++index) {
    const auto &field = record.fields[index];
    if (!fields.empty())
      fields += ", ";
    fields += mlirString(field.first);
    Value value = coerce(expression(initialisers[index]), field.second, loc,
                         "field `" + field.first + "`");
    values.push_back(std::move(value));
  }
  std::string name = emitter_->ssa(
      "vv.construct(" + joinSSA(values) + ") {fields = [" + fields + "]} : " +
      joinTypes(values) + " -> " + record.text + " " + loc.mlir());
  return Value{name, record};
}

Value Lowerer::assignment(Expr *lhs, Value value, Loc loc) {
  if (!lhs)
    return gapValue(VVType::unknownType(), loc, "assignment without a target");
  if (auto *reference = dyn_cast<DeclRefExpr>(peel(lhs))) {
    if (auto *variable = dyn_cast<VarDecl>(reference->getDecl()))
      return assignToVariable(variable, std::move(value), loc);
  }
  if (auto *member = dyn_cast<MemberExpr>(peel(lhs)))
    return assignToField(member, std::move(value), loc);
  return gapValue(types_.map(lhs ? lhs->getType() : QualType()).type, loc,
                  "assignment to an lvalue outside the analysed slice");
}

Value Lowerer::assignToVariable(VarDecl *variable, Value value, Loc loc) {
  pending_.erase(variable);
  MappedType mapped = types_.map(variable->getType());
  Value coerced = coerce(std::move(value), mapped.type, loc,
                         "assignment to `" + variable->getNameAsString() + "`");
  bind(variable, coerced);
  return coerced;
}

Value Lowerer::assignToField(MemberExpr *member, Value value, Loc loc) {
  const auto *field = dyn_cast<FieldDecl>(member->getMemberDecl());
  auto *reference = dyn_cast<DeclRefExpr>(peel(member->getBase()));
  VarDecl *variable = reference ? dyn_cast<VarDecl>(reference->getDecl()) : nullptr;
  if (!field || !variable)
    return gapValue(types_.map(member->getType()).type, loc,
                    "assignment to a field of a value that is not a local");

  auto stillPending = pending_.find(variable);
  if (stillPending != pending_.end()) {
    Value base = lookup(variable);
    const VVType *fieldType = base.type.fieldType(field->getName());
    if (!fieldType)
      return gapValue(types_.map(member->getType()).type, loc,
                      "field `" + field->getNameAsString() +
                          "` is not part of the record");
    Value coerced = coerce(value, *fieldType, loc, "field `" + field->getNameAsString() + "`");
    stillPending->second.fields[field->getNameAsString()] = coerced;
    return coerced;
  }
  Value base = expression(member->getBase());
  if (!base.valid() || !base.type.isRecord())
    return gapValue(types_.map(member->getType()).type, loc,
                    "field assignment on " + base.type.text);
  const VVType *fieldType = base.type.fieldType(field->getName());
  if (!fieldType)
    return gapValue(types_.map(member->getType()).type, loc,
                    "field `" + field->getNameAsString() +
                        "` is not part of the record");

  // A record is a value: writing a field rebuilds the record.  This is the
  // value-semantics model DESIGN §5.3 selects for a non-escaping local.
  std::vector<Value> values;
  std::string fields;
  for (const auto &entry : base.type.fields) {
    if (!fields.empty())
      fields += ", ";
    fields += mlirString(entry.first);
    if (entry.first == field->getName()) {
      values.push_back(coerce(value, entry.second, loc,
                              "field `" + entry.first + "`"));
      continue;
    }
    std::string name = emitter_->ssa("vv.field " + base.ssa + " {field = " +
                                     mlirString(entry.first) + "} : " +
                                     base.type.text + " -> " + entry.second.text +
                                     " " + loc.mlir());
    values.push_back(Value{name, entry.second});
  }
  std::string name = emitter_->ssa(
      "vv.construct(" + joinSSA(values) + ") {fields = [" + fields + "]} : " +
      joinTypes(values) + " -> " + base.type.text + " " + loc.mlir());
  bind(variable, Value{name, base.type});
  return values.empty() ? Value() : Value{values[0].ssa, values[0].type};
}

//===----------------------------------------------------------------------===//
// Calls
//===----------------------------------------------------------------------===//

bool Lowerer::isDSL(const FunctionDecl *function, llvm::StringRef name) const {
  if (!function || function->getName() != name)
    return false;
  const DeclContext *context = function->getDeclContext();
  while (context) {
    if (const auto *namespaceDecl = dyn_cast<NamespaceDecl>(context))
      return namespaceDecl->getName() == "veryveri";
    if (!context->isNamespace())
      return false;
    context = context->getParent();
  }
  return false;
}

std::string Lowerer::argumentText(Expr *argument, llvm::StringRef fallback) {
  // The macros stringify their argument and pass it as `const char *`, so the
  // literal sits under a decay cast.
  Expr *current = argument;
  while (current) {
    if (auto *implicit = dyn_cast<ImplicitCastExpr>(current)) {
      current = implicit->getSubExpr();
      continue;
    }
    if (auto *cleanups = dyn_cast<ExprWithCleanups>(current)) {
      current = cleanups->getSubExpr();
      continue;
    }
    if (auto *constant = dyn_cast<ConstantExpr>(current)) {
      current = constant->getSubExpr();
      continue;
    }
    break;
  }
  if (const auto *literal = dyn_cast_or_null<StringLiteral>(current)) {
    if (!literal->getString().empty())
      return literal->getString().str();
  }
  return fallback.str();
}

Value Lowerer::dslRequire(CallExpr *call, Loc loc, bool onReject) {
  if (call->getNumArgs() < 1)
    return gapValue(VVType::voidType(), loc, "`V_REQUIRE` without a condition");
  Value condition = asBool(expression(peel(call->getArg(0))),
                           locOfExpr(call->getArg(0)), "`V_REQUIRE` condition");
  std::string text = argumentText(call->getNumArgs() > 1 ? call->getArg(1) : nullptr,
                                  "require");
  std::string attributes = "{vv.reason = " + mlirString(text);
  if (onReject)
    attributes += ", on_reject";
  attributes += "}";
  emitter_->op("vv.require " + condition.ssa + " " + attributes + " " + loc.mlir());
  return Value();
}

Value Lowerer::dslEnsure(CallExpr *call, Loc loc, bool onReject) {
  if (call->getNumArgs() < 1)
    return gapValue(VVType::voidType(), loc, "`V_ENSURE` without a condition");
  Value condition = asBool(expression(peel(call->getArg(0))),
                           locOfExpr(call->getArg(0)), "`V_ENSURE` condition");
  std::string text = argumentText(call->getNumArgs() > 1 ? call->getArg(1) : nullptr,
                                  "ensure");

  // `result` is observed by the clause; the design names the value the caller
  // receives, so a local called `result` is passed along.
  Value observed;
  auto found = byName_.find("result");
  if (found != byName_.end()) {
    auto entry = env_.find(found->getValue());
    if (entry != env_.end())
      observed = entry->second;
  }

  std::string payload = "vv.ensure " + condition.ssa;
  if (observed.valid() && !observed.type.isVoid())
    payload += " result " + observed.ssa + " : " + observed.type.text;
  std::string attributes = "{vv.predicate = " + mlirString(text);
  if (onReject)
    attributes += ", on = \"reject\"";
  attributes += "}";
  emitter_->op(payload + " " + attributes + " " + loc.mlir());
  if (!onReject)
    noteEnsureSite(EnsureSite{loc});
  return Value();
}

Value Lowerer::dslSnapshot(CallExpr *call, Loc loc) {
  if (call->getNumArgs() != 1)
    return gapValue(VVType::unknownType(), loc, "`V_SNAPSHOT` argument list");
  Value value = expression(peel(call->getArg(0)));
  if (!value.valid())
    return gapValue(VVType::unknownType(), loc, "`V_SNAPSHOT` without a value");
  std::string snapshot = emitter_->ssa("vv.snapshot " + value.ssa + " : " +
                                       value.type.text + " " + loc.mlir());
  std::string old = emitter_->ssa("vv.old " + snapshot + " : " +
                                  VVType::snapshotType(value.type).text + " " +
                                  loc.mlir());
  // The value is the entry-time capture; a later read re-emits `vv.old`.
  return Value{old, value.type, snapshot};
}

bool Lowerer::isUnreachableMarker(const FunctionDecl *function) const {
  if (!function)
    return false;
  llvm::StringRef name = function->getName();
  return name == "__builtin_unreachable" || name == "llvm_unreachable" ||
         name == "llvm_unreachable_internal";
}

Value Lowerer::markUnreachable(Loc loc, llvm::StringRef reason) {
  Value falsity = boolConstant(false, loc);
  std::string text = reason.empty()
                         ? "the source marks this path unreachable"
                         : reason.str() + ": the source marks this path unreachable";
  emitter_->op("vv.assume " + falsity.ssa + " {reason = " + mlirString(text) + "} " +
               loc.mlir());
  assumptions_.push_back(text + " (" + loc.shortText() + ")");
  module_.addAssumption(text + " (" + loc.shortText() + ", @" + symbol_ + ")");
  // The block still needs a terminator, and the value a non-void path would
  // produce is not defined.  It is written as a place-holder that says so, so a
  // reader never mistakes it for a normal return.
  if (returnsVoid_) {
    emitter_->op("return " + loc.mlir());
  } else {
    const std::string gap =
        "no value: the path is marked unreachable by the source";
    std::string value = emitter_->ssa("vv.unsupported {what = " + mlirString(gap) +
                                      "} : " + returnType_.text + " " + loc.mlir());
    emitter_->op("return " + value + " : " + returnType_.text + " " + loc.mlir());
  }
  emitter_->terminate();
  return Value();
}

Value Lowerer::memberCall(CXXMemberCallExpr *callExpression, Loc loc) {
  const CXXMethodDecl *method = callExpression->getMethodDecl();
  Expr *object = callExpression->getImplicitObjectArgument();
  if (!method || !object)
    return opaqueCall(method, callExpression, loc);
  const llvm::StringRef name = method->getName();
  const VVType objectType =
      types_.map(object->getType().getNonReferenceType().getUnqualifiedType()).type;

  // A conversion to a modelled string type (`std::string` where a `string_view`
  // is expected) materialises nothing: the value is already that string.
  if (isa<CXXConversionDecl>(method) && callExpression->getNumArgs() == 0) {
    const VVType target =
        types_.map(callExpression->getType().getCanonicalType()).type;
    if (target.isString() && objectType.isString()) {
      Value view = expression(object);
      if (view.valid() && view.type.isString())
        return view;
    }
  }

  // `llvm::StringRef::str()` materialises a `std::string` from a view: when the
  // view is a modelled string the value is already there.
  if (objectType.isString() && callExpression->getNumArgs() == 0 &&
      name == "str") {
    Value view = expression(object);
    if (view.valid() && view.type.isString())
      return view;
    return gapValue(VVType::stringType(), loc,
                    "`str()` on a value that is not a modelled string");
  }

  // `v.empty()`, `v.size()`, `s.empty()`, `s.length()`: the length of a value.
  if ((objectType.isSeq() || objectType.isString()) &&
      callExpression->getNumArgs() == 0 &&
      (name == "empty" || name == "size" || name == "length")) {
    Value sequence = expression(object);
    if (!sequence.valid() || sequence.type.text != objectType.text)
      return gapValue(types_.map(callExpression->getType()).type, loc,
                      "`" + name.str() + "()` on a value that is not tracked");
    std::string length = emitter_->ssa("vv.len " + sequence.ssa + " : " +
                                       sequence.type.text + " " + loc.mlir());
    Value count{length, VVType::intType(64, true)};
    if (name == "empty")
      return compareValues(count, intConstant(0, loc), "eq", loc);
    return count;
  }

  // `v.push_back(x)` / `v.emplace_back(x)`: a sequence is a value, so the append
  // produces a new sequence and the variable or field is rebound.  A vector that
  // is reachable through a reference or pointer may be changed by someone else,
  // so that case is a gap rather than a guess.
  if (objectType.isSeq() && objectType.element &&
      (name == "push_back" || name == "emplace_back") &&
      callExpression->getNumArgs() == 1) {
    Expr *target = peel(object);
    VarDecl *variable = nullptr;
    MemberExpr *field = nullptr;
    if (auto *reference = dyn_cast<DeclRefExpr>(target)) {
      variable = dyn_cast<VarDecl>(reference->getDecl());
    } else if (auto *member = dyn_cast<MemberExpr>(target)) {
      field = member;
      if (!member->isArrow())
        if (auto *base = dyn_cast<DeclRefExpr>(peel(member->getBase())))
          variable = dyn_cast<VarDecl>(base->getDecl());
    }
    const bool owned = variable && !variable->getType()->isReferenceType() &&
                       !variable->getType()->isPointerType();
    if (!owned) {
      (void)gapValue(VVType::unknownType(), loc,
                     "`" + name.str() + "` on a vector reachable through a "
                     "reference, pointer or temporary");
      return Value();
    }
    Value sequence = expression(object);
    Expr *argument = callExpression->getArg(0);
    Value element = coerce(expression(argument), *objectType.element,
                           locOfExpr(argument), "element appended to a vector");
    if (!sequence.valid() || !element.valid()) {
      (void)gapValue(VVType::unknownType(), loc,
                     "`" + name.str() + "` with an untracked vector or element");
      return Value();
    }
    Value appended{emitter_->ssa("vv.seq.append " + sequence.ssa + ", " +
                                 element.ssa + " : " + sequence.type.text + ", " +
                                 element.type.text + " " + loc.mlir()),
                   sequence.type};
    if (field)
      (void)assignToField(field, appended, loc);
    else
      (void)assignToVariable(variable, appended, loc);
    return Value();
  }
  return opaqueCall(method, callExpression, loc);
}

Value Lowerer::call(CallExpr *callExpression, Loc loc) {
  const FunctionDecl *callee = callExpression->getDirectCallee();

  if (isUnreachableMarker(callee)) {
    std::string reason;
    if (callExpression->getNumArgs() > 0)
      reason = argumentText(callExpression->getArg(0), "");
    return markUnreachable(loc, reason);
  }
  if (const auto *method = dyn_cast_or_null<CXXMethodDecl>(callee)) {
    if (!method->isStatic())
      return opaqueCall(method, callExpression, loc);
  }
  // `std::to_string(n)` is the decimal spelling of an integer.
  if (callee && callee->getName() == "to_string" &&
      callExpression->getNumArgs() == 1 && callee->isInStdNamespace()) {
    Value argument = expression(callExpression->getArg(0));
    if (argument.valid() && argument.type.isInt())
      return Value{emitter_->ssa("vv.string.of_int " + argument.ssa +
                                 " : !vv.int -> !vv.string " + loc.mlir()),
                   VVType::stringType()};
    return gapValue(VVType::stringType(), loc,
                    "`std::to_string` of " +
                        (argument.valid() ? argument.type.text
                                          : std::string("an untracked value")) +
                        " is not modelled");
  }
  if (isDSL(callee, "require"))
    return dslRequire(callExpression, loc, /*onReject=*/false);
  if (isDSL(callee, "ensure"))
    return dslEnsure(callExpression, loc, /*onReject=*/false);
  if (isDSL(callee, "ensureOnReject"))
    return dslEnsure(callExpression, loc, /*onReject=*/true);
  if (isDSL(callee, "snapshot"))
    return dslSnapshot(callExpression, loc);

  if (!callee) {
    // A call through a function pointer or a computed callee: the arguments are
    // still evaluated, but the target is not part of the analysed slice.
    for (Expr *argument : callExpression->arguments())
      (void)expression(argument);
    (void)expression(callExpression->getCallee());
    return gapValue(types_.map(callExpression->getType()).type, loc,
                    "call through a function pointer");
  }
  return analysedCall(callee, callExpression, loc);
}

Value Lowerer::analysedCall(const FunctionDecl *callee, CallExpr *callExpression,
                            Loc loc) {
  MappedType mapped = types_.map(callee->getReturnType());
  const FunctionDecl *definition = module_.definitionFor(callee);
  if (!definition || !isAnalysable(definition))
    return opaqueCall(callee, callExpression, loc);
  if (callExpression->getNumArgs() != definition->getNumParams())
    return opaqueCall(callee, callExpression, loc);

  std::vector<Value> arguments;
  for (size_t index = 0; index < callExpression->getNumArgs(); ++index) {
    Value argument = expression(callExpression->getArg(index));
    MappedType parameterType =
        types_.mapParameter(definition->getParamDecl(index));
    argument = coerce(std::move(argument), parameterType.type,
                      locOfExpr(callExpression->getArg(index)),
                      "argument " + std::to_string(index + 1) + " of `" +
                          callee->getNameAsString() + "`");
    arguments.push_back(std::move(argument));
  }

  std::string symbol = module_.request(definition);
  if (!llvm::is_contained(dependencies_, symbol))
    dependencies_.push_back(symbol);

  std::string text = "vv.call @" + symbol + "(" + joinSSA(arguments) + ") : " +
                     joinTypes(arguments) + " -> (" + mapped.type.text + ")";
  if (mapped.type.isVoid()) {
    emitter_->op(text + " " + loc.mlir());
    return Value();
  }
  return Value{emitter_->ssa(text + " " + loc.mlir()), mapped.type};
}

Value Lowerer::opaqueCall(const FunctionDecl *callee, CallExpr *callExpression,
                          Loc loc) {
  MappedType mapped =
      types_.map(callExpression ? callExpression->getType() : QualType());
  std::vector<Value> arguments;
  if (callExpression)
    for (Expr *argument : callExpression->arguments()) {
      Value value = expression(argument);
      if (!value.valid())
        value = gapValue(types_.map(argument->getType()).type,
                         locOfExpr(argument), "argument value");
      arguments.push_back(std::move(value));
    }

  std::string name = callee ? callee->getQualifiedNameAsString()
                            : "unknown";
  std::string text = "vv.opaque_call " + mlirString(name) + "(" +
                     joinSSA(arguments) + ") : " + joinTypes(arguments) + " -> (" +
                     mapped.type.text + ")";
  std::string symbol = "opaque:" + name;
  if (!llvm::is_contained(dependencies_, symbol))
    dependencies_.push_back(symbol);
  recordGap(loc, "call to `" + name +
                     "` is outside the analysed slice: its implementation and "
                     "contract are unknown here");
  if (mapped.type.isVoid()) {
    emitter_->op(text + " " + loc.mlir());
    return Value();
  }
  return Value{emitter_->ssa(text + " " + loc.mlir()), mapped.type};
}

//===----------------------------------------------------------------------===//
// Contracts
//===----------------------------------------------------------------------===//

void Lowerer::captureOldValues() {
  // `old(expr)` is the entry-time value: the capture has to happen at the
  // entry, before the body can change anything (DESIGN §4.4).
  for (const ContractClause &clause : contract_.clauses) {
    if (clause.kind != ContractClause::Kind::Ensure || !clause.error.empty())
      continue;
    std::vector<const ConditionExpr *> pending{&clause.condition};
    while (!pending.empty()) {
      const ConditionExpr *node = pending.back();
      pending.pop_back();
      for (const ConditionExpr &child : node->children)
        pending.push_back(&child);
      if (node->kind != ConditionExpr::Kind::Old || node->children.empty())
        continue;
      std::string key = node->children.front().sourceText();
      if (oldValues_.count(key))
        continue;
      Loc entry = locOf(function_->getLocation());
      Value value = lowerCondition(node->children.front(), entry);
      if (!value.valid())
        continue;
      std::string snapshot = emitter_->ssa("vv.snapshot " + value.ssa + " : " +
                                           value.type.text + " " + entry.mlir());
      // Only the capture happens at entry; the read-back belongs to the clause
      // and is emitted there, so the module shows where the value is observed.
      oldValues_[key] = Value{snapshot, value.type};
    }
  }
}

void Lowerer::openTrustScope(Loc loc) {
  (void)loc;
  std::string attributes =
      "{contract = " +
      mlirString(contract_.declaredLines.empty() ? "declared unsafe contract"
                                                 : contract_.declaredLines) +
      ", reason = " +
      mlirString(contract_.reason.empty() ? "declared unsafe contract"
                                          : contract_.reason) +
      ", audit_status = " + mlirString(contract_.auditStatus);
  if (!contract_.auditDigest.empty())
    attributes += ", audit_digest = " + mlirString(contract_.auditDigest);
  attributes += "}";
  emitter_->openRegion("vv.trust_scope attributes " + attributes);
}

void Lowerer::closeTrustScope(Loc loc) {
  emitter_->op("vv.yield " + loc.mlir());
  emitter_->closeRegion(loc);
}

void Lowerer::emitContractRequires() {
  for (const ContractClause &clause : contract_.clauses) {
    if (clause.kind != ContractClause::Kind::Require)
      continue;
    Loc loc{contractFile_, clause.line, clause.column};
    if (!clause.error.empty()) {
      Value gap = gapValue(VVType::boolType(), loc,
                           "contract clause `" + clause.text + "`: " + clause.error);
      emitter_->op("vv.require " + gap.ssa + " {vv.reason = " +
                   mlirString(clause.text) + "} " + loc.mlir());
      continue;
    }
    Value condition = asBool(lowerCondition(clause.condition, loc), loc,
                             "contract precondition");
    std::string attributes = "{vv.reason = " + mlirString(clause.text);
    if (clause.onReject)
      attributes += ", on_reject";
    attributes += "}";
    if (trustedContract())
      openTrustScope(loc);
    emitter_->op("vv.require " + condition.ssa + " " + attributes + " " +
                 loc.mlir());
    if (trustedContract())
      closeTrustScope(loc);
  }
}

void Lowerer::emitEnsureClause(const ContractClause &clause, Value result,
                               Loc loc) {
  Loc clauseLoc{contractFile_, clause.line, clause.column};
  if (!clause.error.empty()) {
    Value gap = gapValue(VVType::boolType(), clauseLoc,
                         "contract clause `" + clause.text + "`: " + clause.error);
    if (trustedContract())
      openTrustScope(clauseLoc);
    emitter_->op("vv.ensure " + gap.ssa + " {vv.predicate = " +
                 mlirString(clause.text) + "} " + clauseLoc.mlir());
    if (trustedContract())
      closeTrustScope(clauseLoc);
    return;
  }
  Value previous = currentResult_;
  currentResult_ = result;
  Value condition = asBool(lowerCondition(clause.condition, clauseLoc),
                           clauseLoc, "contract postcondition");
  currentResult_ = previous;
  if (clause.on != "reject" && !clause.onReject)
    noteEnsureSite(EnsureSite{clauseLoc});
  std::string payload = "vv.ensure " + condition.ssa;
  if (result.valid() && !result.type.isVoid())
    payload += " result " + result.ssa + " : " + result.type.text;
  std::string attributes = "{vv.predicate = " + mlirString(clause.text);
  if (clause.onReject)
    attributes += ", on = \"reject\"";
  attributes += "}";
  if (trustedContract())
    openTrustScope(clauseLoc);
  emitter_->op(payload + " " + attributes + " " + clauseLoc.mlir());
  if (trustedContract())
    closeTrustScope(clauseLoc);
  (void)loc;
}

void Lowerer::emitContractEnsures(Value result, Loc loc) {
  for (const ContractClause &clause : contract_.clauses) {
    if (clause.kind != ContractClause::Kind::Ensure)
      continue;
    // A rejection postcondition describes the state at refusal; it is observed
    // at the refusing guard, never on a normal return.
    if (clause.on == "reject" || clause.onReject)
      continue;
    emitEnsureClause(clause, result, loc);
  }
  // The function has a rejection postcondition but no refusing branch: the
  // clause is still part of the claim, and the driver reports the missing
  // rejection path rather than the clause disappearing.
  if (!rejectClausesEmitted_) {
    for (const ContractClause &clause : contract_.clauses) {
      if (clause.kind != ContractClause::Kind::Ensure)
        continue;
      if (clause.on != "reject" && !clause.onReject)
        continue;
      emitEnsureClause(clause, Value(), loc);
      rejectClausesEmitted_ = true;
    }
  }
  (void)loc; // the clause locations are the observation points, not the exit's
}

void Lowerer::emitRejectClauses(Loc loc) {
  for (const ContractClause &clause : contract_.clauses) {
    if (clause.kind != ContractClause::Kind::Ensure)
      continue;
    if (clause.on != "reject" && !clause.onReject)
      continue;
    emitEnsureClause(clause, Value(), loc);
    rejectClausesEmitted_ = true;
  }
}

Value Lowerer::lowerCondition(const ConditionExpr &condition, Loc loc) {
  switch (condition.kind) {
  case ConditionExpr::Kind::Integer:
    return intConstant(condition.integer, loc);
  case ConditionExpr::Kind::String:
    return stringConstant(condition.text, loc);
  case ConditionExpr::Kind::Path: {
    if (condition.path.empty())
      return gapValue(VVType::unknownType(), loc, "empty path in contract");
    if (condition.path[0] == "result" && currentResult_.valid()) {
      Value value = currentResult_;
      for (size_t index = 1; index < condition.path.size(); ++index) {
        if (!value.type.isRecord())
          return gapValue(VVType::unknownType(), loc,
                          "`" + condition.sourceText() + "` is not a field read");
        const VVType *fieldType = value.type.fieldType(condition.path[index]);
        if (!fieldType)
          return gapValue(VVType::unknownType(), loc,
                          "`result` has no field `" + condition.path[index] + "`");
        std::string name = emitter_->ssa(
            "vv.field " + value.ssa + " {field = " +
            mlirString(condition.path[index]) + "} : " + value.type.text + " -> " +
            fieldType->text + " " + loc.mlir());
        value = Value{name, *fieldType};
      }
      return value;
    }
    auto found = byName_.find(condition.path[0]);
    if (found == byName_.end())
      return gapValue(VVType::unknownType(), loc,
                      "`" + condition.path[0] +
                          "` is not a parameter or local of this function");
    Value value = env_[found->getValue()];
    for (size_t index = 1; index < condition.path.size(); ++index) {
      if (!value.valid() || !value.type.isRecord())
        return gapValue(VVType::unknownType(), loc,
                        "`" + condition.sourceText() + "` is not a field read");
      const VVType *fieldType = value.type.fieldType(condition.path[index]);
      if (!fieldType)
        return gapValue(VVType::unknownType(), loc,
                        "`" + condition.path[0] + "` has no field `" +
                            condition.path[index] + "`");
      std::string name = emitter_->ssa(
          "vv.field " + value.ssa + " {field = " +
          mlirString(condition.path[index]) + "} : " + value.type.text + " -> " +
          fieldType->text + " " + loc.mlir());
      value = Value{name, *fieldType};
    }
    return value;
  }
  case ConditionExpr::Kind::Old: {
    if (condition.children.empty())
      return gapValue(VVType::unknownType(), loc, "`old` without an expression");
    auto found = oldValues_.find(condition.children.front().sourceText());
    if (found == oldValues_.end())
      return gapValue(VVType::unknownType(), loc,
                      "`" + condition.sourceText() + "` was not captured");
    const Value &snapshot = found->getValue();
    std::string old = emitter_->ssa("vv.old " + snapshot.ssa + " : " +
                                    VVType::snapshotType(snapshot.type).text + " " +
                                    loc.mlir());
    return Value{old, snapshot.type};
  }
  case ConditionExpr::Kind::Unary: {
    Value operand = lowerCondition(condition.children.front(), loc);
    if (condition.text == "-") {
      Value zero = intConstant(0, loc);
      return integerBinary("sub", zero, operand, loc);
    }
    return boolNot(asBool(std::move(operand), loc, "contract negation"), loc);
  }
  case ConditionExpr::Kind::Binary: {
    Value left = lowerCondition(condition.children[0], loc);
    Value right = lowerCondition(condition.children[1], loc);
    if (condition.text == "&&")
      return boolAnd(asBool(left, loc, "contract conjunction"),
                     asBool(right, loc, "contract conjunction"), loc);
    if (condition.text == "||")
      return boolOr(asBool(left, loc, "contract disjunction"),
                    asBool(right, loc, "contract disjunction"), loc);
    if (!left.type.isInt() || !right.type.isInt())
      return gapValue(VVType::intType(64, true), loc,
                      "arithmetic on " + left.type.text + " and " + right.type.text +
                          " in a contract");
    const char *mnemonic = condition.text == "+"   ? "add"
                           : condition.text == "-" ? "sub"
                           : condition.text == "*" ? "mul"
                           : condition.text == "/" ? "div"
                                                   : "rem";
    return integerBinary(mnemonic, left, right, loc);
  }
  case ConditionExpr::Kind::Compare: {
    Value left = lowerCondition(condition.children[0], loc);
    Value right = lowerCondition(condition.children[1], loc);
    llvm::StringRef predicate = condition.text == "=="   ? "eq"
                                : condition.text == "!=" ? "ne"
                                : condition.text == "<"  ? "slt"
                                : condition.text == "<=" ? "sle"
                                : condition.text == ">"  ? "sgt"
                                                         : "sge";
    if (left.type.text != right.type.text)
      return gapValue(VVType::boolType(), loc,
                      "comparison of " + left.type.text + " and " +
                          right.type.text + " in a contract");
    return compareValues(left, right, predicate, loc);
  }
  }
  return gapValue(VVType::unknownType(), loc, "contract expression outside the slice");
}

//===----------------------------------------------------------------------===//
// Entry point
//===----------------------------------------------------------------------===//

std::string Lowerer::lower() {
  SourceLocation functionLocation = function_->getLocation();
  PresumedLoc presumed = sources_.getPresumedLoc(functionLocation);
  ownerFile_ = presumed.isInvalid() ? "unknown" : presumed.getFilename();
  Loc functionLoc = locOf(functionLocation);

  // Signature
  std::string parameters;
  std::string domain;
  std::vector<MappedType> parameterTypes;
  for (unsigned index = 0; index < function_->getNumParams(); ++index) {
    const ParmVarDecl *parameter = function_->getParamDecl(index);
    MappedType mapped = types_.mapParameter(parameter);
    if (!mapped.gap.empty())
      recordGap(locOf(parameter->getLocation()), mapped.gap);
    if (!parameters.empty())
      parameters += ", ";
    parameters += "%arg" + std::to_string(index) + ": " + mapped.type.text;
    parameterTypes.push_back(mapped);
  }
  domain = types_.domainOf(function_->parameters());

  MappedType returnMapped = types_.map(function_->getReturnType());
  returnsVoid_ = returnMapped.type.isVoid();
  returnType_ = returnMapped.type;

  std::string header = "func.func @" + symbol_ + "(" + parameters + ")";
  if (!returnsVoid_)
    header += " -> " + returnType_.text;

  emitter_ = std::make_unique<FunctionEmitter>(header, "", functionLoc);

  for (unsigned index = 0; index < function_->getNumParams(); ++index)
    bind(function_->getParamDecl(index),
         Value{"%arg" + std::to_string(index), parameterTypes[index].type});

  contractFile_ = ownerFile_;
  if (!isProperty_)
    contract_ = Contract::forDecl(context_, function_);

  if (!isProperty_) {
    Loc entry = locOf(functionLocation);
    emitter_->op("vv.observe {kind = \"entry\"} " + entry.mlir());
    captureOldValues();
    emitContractRequires();
  }

  if (function_->getBody())
    statement(function_->getBody());

  if (!emitter_->terminated()) {
    if (!isProperty_)
      emitContractEnsures(Value(), locOfStmt(function_->getBody()));
    if (pendingExitGuard_) {
      emitExitGuards(*pendingExitGuard_);
      pendingExitGuard_.reset();
    }
    // A function with no refusing branch still declares a rejection
    // postcondition: keep the claim, so the missing path is reported rather
    // than the clause silently disappearing.
    if (!rejectClausesEmitted_)
      emitRejectClauses(locOfStmt(function_->getBody()));
    if (returnsVoid_) {
      emitter_->op("return " + locOfStmt(function_->getBody()).mlir());
    } else {
      Value gap = gapValue(returnType_, locOfStmt(function_->getBody()),
                           "control reaches the end of a non-void function");
      emitter_->op("return " + gap.ssa + " : " + returnType_.text + " " +
                   locOfStmt(function_->getBody()).mlir());
    }
    emitter_->terminate();
  }

  // Attributes the verification driver reads: the declared domain, the target
  // level and downgrade budget from `@contract`, and the symbols this function
  // depends on (DESIGN §6.4).
  std::string attributes;
  auto appendAttribute = [&attributes](std::string text) {
    if (!attributes.empty())
      attributes += ", ";
    attributes += text;
  };
  std::string fullDomain = domain;
  for (const std::string &note : domainNotes_)
    fullDomain += "; domain obligation: " + note;
  if (fullDomain.empty())
    fullDomain = "no parameters";
  appendAttribute("vv.domain = " + mlirString(fullDomain));
  if (contract_.target)
    appendAttribute("vv.target = " + mlirString(*contract_.target));
  if (contract_.maxDowngrade)
    appendAttribute("vv.max_downgrade = " + std::to_string(*contract_.maxDowngrade));
  if (!dependencies_.empty()) {
    std::string list;
    for (const std::string &dependency : dependencies_) {
      if (!list.empty())
        list += ", ";
      list += mlirString(dependency);
    }
    appendAttribute("vv.dependencies = [" + list + "]");
  }

  emitter_->setAttributes(attributes);
  return emitter_->render();
}

} // namespace

//===----------------------------------------------------------------------===//
// ModuleBuilder
//===----------------------------------------------------------------------===//

std::string Gap::sortKey() const {
  return file + ":" + std::to_string(line) + ":" + std::to_string(column) + ":" +
         owner + ":" + what;
}

void ModuleBuilder::addUnit(ASTContext &context,
                            const DefinitionIndex &definitions) {
  unitContexts_.push_back(&context);
  unitIndexes_.push_back(&definitions);
  unitTypes_.push_back(std::make_unique<TypeMapper>(context));
}

TypeMapper &ModuleBuilder::typesFor(ASTContext &context) {
  for (size_t index = 0; index < unitContexts_.size(); ++index)
    if (unitContexts_[index] == &context)
      return *unitTypes_[index];
  // A context that was never registered still gets a mapper: the alternative is
  // reading one translation unit's types through another's ASTContext.
  unitContexts_.push_back(&context);
  unitIndexes_.push_back(nullptr);
  unitTypes_.push_back(std::make_unique<TypeMapper>(context));
  return *unitTypes_.back();
}

const FunctionDecl *ModuleBuilder::definitionFor(const FunctionDecl *callee) {
  if (!callee)
    return nullptr;
  if (callee->doesThisDeclarationHaveABody())
    return callee;
  if (const FunctionDecl *definition = callee->getDefinition())
    return definition;
  const std::string qualified = callee->getQualifiedNameAsString();
  for (const DefinitionIndex *index : unitIndexes_) {
    if (!index)
      continue;
    auto found = index->find(qualified);
    if (found != index->end())
      return found->second;
  }
  // The definition lives in another translation unit: the lookup parses the
  // source the compilation database names and registers it, so the callee is
  // lowered into this module instead of becoming an opaque call.
  if (lookup_)
    return lookup_(qualified);
  return nullptr;
}

std::string ModuleBuilder::uniqueSymbol(llvm::StringRef base) {
  auto found = symbolCounts_.find(base);
  if (found == symbolCounts_.end()) {
    symbolCounts_[base] = 1;
    return base.str();
  }
  unsigned &count = found->getValue();
  ++count;
  return base.str() + "_" + std::to_string(count);
}

std::string ModuleBuilder::symbolFor(const FunctionDecl *definition) {
  auto found = symbols_.find(definition);
  if (found != symbols_.end())
    return found->second;
  // One definition per symbol: the same function seen through a declaration in
  // one translation unit and the definition in another keeps one symbol.
  const std::string qualified = definition->getQualifiedNameAsString();
  auto byName = symbolsByName_.find(qualified);
  if (byName != symbolsByName_.end()) {
    symbols_[definition] = byName->getValue();
    return byName->getValue();
  }
  std::string symbol = uniqueSymbol(sanitizeSymbol(qualified));
  symbols_[definition] = symbol;
  symbolsByName_[qualified] = symbol;
  return symbol;
}

std::string ModuleBuilder::request(const FunctionDecl *definition) {
  auto found = symbols_.find(definition);
  if (found != symbols_.end() && lowered_.lookup(definition))
    return found->second;

  std::string symbol = symbolFor(definition);
  if (lowered_.lookup(definition))
    return symbol;
  const std::string qualified = definition->getQualifiedNameAsString();
  if (loweredByName_.lookup(qualified)) {
    // Already lowered from another translation unit's copy of the definition.
    lowered_[definition] = true;
    return symbol;
  }
  // Marked before lowering so recursion produces a `vv.call` to the symbol
  // being defined rather than descending forever, and mutual recursion between
  // two translation units terminates the same way.
  lowered_[definition] = true;
  loweredByName_[qualified] = true;

  Lowerer lowerer(*this, definition->getASTContext(),
                  typesFor(definition->getASTContext()), definition, symbol,
                  /*isProperty=*/false);
  addFunction(lowerer.lower());
  return symbol;
}

std::string ModuleBuilder::lowerProperty(const PropertyInfo &property) {
  const FunctionDecl *function = property.function;
  std::string symbol = uniqueSymbol(sanitizeSymbol(property.name));
  symbols_[function] = symbol;
  lowered_[function] = true;
  loweredByName_[function->getQualifiedNameAsString()] = true;
  Lowerer lowerer(*this, *property.context, typesFor(*property.context), function,
                  symbol, /*isProperty=*/true);
  addFunction(lowerer.lower());
  return symbol;
}

void ModuleBuilder::addAssumption(const std::string &assumption) {
  if (!llvm::is_contained(assumptions_, assumption))
    assumptions_.push_back(assumption);
}

void ModuleBuilder::addGap(const Gap &gap) {
  for (const Gap &existing : gaps_)
    if (existing.sortKey() == gap.sortKey())
      return;
  gaps_.push_back(gap);
}

std::string veryveri_cc::renderModule(const ModuleBuilder &module) {
  ModuleEmitter emitter;
  for (const std::string &function : module.functions())
    emitter.add(function);
  return emitter.render();
}

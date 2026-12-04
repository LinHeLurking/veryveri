//===- Model.h - finite-state model extracted from the shared IR --*- C++-===//
//
// A temporal task hands the backend a model name and a set of declared atomic
// operations.  This file turns that declaration into the finite-state model the
// checker sees: one state schema, one initial state, one transition per
// declared operation, the declared environment actions, and the invariant and
// temporal predicates.
//
// The operation semantics come from the source function body in the same
// module.  Only the straight-line subset is modelled (field reads, integer
// arithmetic, comparisons, record construction, `scf.if`, calls to analysed
// functions).  Every construct outside that subset becomes a `Gap` carrying its
// source location; nothing is approximated silently.
//
//===----------------------------------------------------------------------===//

#ifndef VERYVERI_BACKENDS_TLC_MODEL_H
#define VERYVERI_BACKENDS_TLC_MODEL_H

#include "mlir/IR/BuiltinOps.h"

#include <cstdint>
#include <memory>
#include <optional>
#include <string>
#include <utility>
#include <vector>

namespace veryveri::tlc {

/// A symbolic value of one model field.  The tree is deliberately small: it is
/// the largest expression language the TLA+ emitter can render exactly.
struct Expr;
using ExprPtr = std::shared_ptr<Expr>;

struct Expr {
  enum class Kind {
    Int,      ///< mathematical integer literal
    Bool,     ///< TRUE / FALSE
    Str,      ///< string literal
    Field,    ///< read one field of the incoming state
    Bin,      ///< `text` is +, -, *, / or %
    Cmp,      ///< `text` is the TLA+ comparison operator
    Ite,      ///< IF a THEN b ELSE c
    Record,   ///< record literal with named fields
    RecordVar ///< the incoming state as a whole
  };

  Kind kind = Kind::Int;
  int64_t intValue = 0;
  bool boolValue = false;
  std::string text;
  ExprPtr a, b, c;
  std::vector<std::pair<std::string, ExprPtr>> fields;

  static ExprPtr integer(int64_t value);
  static ExprPtr boolean(bool value);
  static ExprPtr string(std::string value);
  static ExprPtr field(std::string name);
  static ExprPtr binary(std::string op, ExprPtr lhs, ExprPtr rhs);
  static ExprPtr compare(std::string op, ExprPtr lhs, ExprPtr rhs);
  static ExprPtr ite(ExprPtr condition, ExprPtr thenValue, ExprPtr elseValue);
  static ExprPtr record(std::vector<std::pair<std::string, ExprPtr>> fields);
  static ExprPtr recordVar();
};

/// An explicit coverage gap: a source construct the backend cannot model.
struct Gap {
  std::string where;    ///< "operation @transfer", "init", "invariant ..."
  std::string what;     ///< what could not be modelled
  std::string file;
  unsigned line = 0;
  unsigned column = 0;

  /// "operation @transfer: <what> (file:line:col)".
  std::string describe() const;
};

struct OperationDecl {
  std::string name;
  std::string callee;
  /// `operation` (the default: an implementation operation the runtime
  /// schedules) or `environment` (a step the implementation does not perform).
  std::string kind = "operation";
  std::string file;
  unsigned line = 0;
  unsigned column = 0;
};

struct EnvActionDecl {
  std::string name;
  std::string effect;
  std::string file;
  unsigned line = 0;
  unsigned column = 0;
};

struct InvariantDecl {
  std::string name;
  ExprPtr predicate;
  std::string on; ///< non-empty when the invariant is limited to boundaries
};

struct TemporalDecl {
  std::string name;
  std::string kind; ///< always, eventually or leads_to
  ExprPtr from;     ///< the single predicate, or the source of leads_to
  ExprPtr to;       ///< the target of leads_to
};

struct StateField {
  std::string name;
  mlir::Type type;
};

/// A finite range the model declares for one state value, read from the
/// optional `bounds` attribute of `vv.model`:
///
///   vv.model @pay attributes {bounds = {amount = array<i64: 0, 100>}} : ...
///
/// It is the domain the model admits, not the checker's search budget.
struct DeclaredRange {
  std::string field;
  int64_t lower = 0;
  int64_t upper = 0;
};

/// True for a value the exploration constrains with a numeric range.
bool isIntegerField(const StateField &field);

/// The finite range the checker actually explored for one value, intersected
/// from every source that constrains it.  This is what a bounded conclusion
/// must state so a caller can be refused outside it without reading prose.
struct ValueBound {
  std::string variable;
  int64_t lower = 0;
  int64_t upper = 0;
  bool hasLower = true;
  bool hasUpper = true;
};

/// One atomic step of the model.
struct Transition {
  std::string operation; ///< declared operation name, exactly as written
  ExprPtr guard;         ///< conjunction of vv.require conditions; null: always
  /// Successor state.  Null means the operation observes state without
  /// changing it (a stuttering step), which is what a function returning
  /// something other than the state type means in a functional state model.
  ExprPtr successor;
  bool stuttering = false;
  /// Environment steps take part in `Next` but not in the fairness set.
  bool environment = false;
};

struct ModelSpec {
  std::string symbol;     ///< "ledger"
  /// Where the model is declared, for gaps that belong to the model itself.
  std::string file;
  unsigned line = 0;
  unsigned column = 0;
  std::vector<StateField> state;
  std::vector<DeclaredRange> declaredRanges;
  std::vector<std::pair<std::string, ExprPtr>> initial;
  std::vector<OperationDecl> operations;
  std::vector<EnvActionDecl> envActions;
  std::vector<InvariantDecl> invariants;
  std::vector<TemporalDecl> temporal;
  std::vector<Transition> transitions;
  std::vector<Gap> gaps;
};

/// Extracts the model named `modelName` (a leading '@' is accepted) and
/// translates every declared operation from its source function body.
std::optional<ModelSpec> extractModel(mlir::ModuleOp module,
                                      llvm::StringRef modelName,
                                      std::string &error);

/// Renders an expression as TLA+.  Returns std::nullopt when the expression is
/// not a scalar the emitter can render (a whole record, for example).
std::optional<std::string> emitScalar(const ExprPtr &expr);

/// Evaluates a constant expression; std::nullopt when it reads state.
std::optional<ExprPtr> foldConstant(const ExprPtr &expr);

} // namespace veryveri::tlc

#endif // VERYVERI_BACKENDS_TLC_MODEL_H

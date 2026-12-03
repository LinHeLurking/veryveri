//===- Contract.h - `@contract` doc comments ------------------------------===//
//
// A production function can carry its contract in a doc comment (DESIGN §4.3,
// the C++ spelling of the syntax examples/functions/*.py use):
//
//   /// @contract
//   /// verify: proved
//   /// max_downgrade: 0
//   /// require amount >= 0
//   /// ensure result.balance == old(account.balance) - amount
//
// The comment is data, not a check: the lowering turns every line into an
// operation with a source location, and the driver decides what evidence the
// clause has.  Conditions are parsed into a tiny expression tree so arithmetic,
// field reads, `old(...)` and `result` keep their meaning instead of being
// forwarded as opaque text.
//
//===----------------------------------------------------------------------===//

#ifndef VERYVERI_CC_CONTRACT_H
#define VERYVERI_CC_CONTRACT_H

#include "clang/AST/Decl.h"

#include <memory>
#include <optional>
#include <string>
#include <vector>

namespace veryveri_cc {

/// A parsed condition from a contract line.
struct ConditionExpr {
  enum class Kind {
    Integer,
    String,
    /// A name path such as `account` or `account.balance`.
    Path,
    /// `old(expr)`: the entry-time value of `expr` (DESIGN §4.4).
    Old,
    /// Prefix `-`/`!`.
    Unary,
    /// `+ - * / %`, `&&`, `||`.
    Binary,
    /// `== != < <= > >=`.
    Compare
  };

  Kind kind = Kind::Integer;
  long long integer = 0;
  std::string text;                // string literal, operator, or path segment
  std::vector<std::string> path;   // for Kind::Path
  std::vector<ConditionExpr> children;
  unsigned line = 0;
  unsigned column = 0;

  /// Renders the tree back into source-like text, used for `vv.predicate` and
  /// diagnostics so the report always shows what the developer wrote.
  std::string sourceText() const;
};

/// One `require`/`ensure` line of a contract.
struct ContractClause {
  enum class Kind { Require, Ensure };
  Kind kind = Kind::Require;
  /// `require P else reject` / `ensure Q on reject`.
  bool onReject = false;
  /// `ensure Q on return` (the default) or `on exit`.
  std::string on = "return";
  std::string text;
  ConditionExpr condition;
  unsigned line = 0;
  unsigned column = 0;
  /// Non-empty when the line could not be parsed; the lowering then records a
  /// gap instead of dropping the clause.
  std::string error;
};

/// The whole `@contract` block of one declaration.
struct Contract {
  bool present = false;
  std::optional<std::string> target;
  std::optional<int> maxDowngrade;
  std::vector<ContractClause> clauses;

  /// Reads and parses the comment attached to `function`, if any.
  static Contract forDecl(clang::ASTContext &context,
                          const clang::FunctionDecl *function);
};

} // namespace veryveri_cc

#endif // VERYVERI_CC_CONTRACT_H

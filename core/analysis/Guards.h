//===- Guards.h - runtime_checked evidence from source guards ----*- C++ -*-===//
//
// `runtime_checked` is not "the tool wrapped the function".  It is the static
// confirmation that the source itself refuses to continue on a bad input and
// refuses to return a bad result:
//
//   entry: every supported path meets a guard whose condition implies the
//          `require` clause, before any computation or observable effect;
//   exit:  every normal return is preceded by a guard whose condition implies
//          the `ensure` clause, after the result exists;
//   the guard actually refuses (raises, rejects, aborts) rather than logging;
//   the check expression is pure and adjacent to the return it protects.
//
// Whatever cannot be confirmed stays a located gap.  A function with a gap is
// never `runtime_checked`: the level claims that the supported paths are
// protected, so an unanalysed branch has to be visible.
//
//===----------------------------------------------------------------------===//

#ifndef VERYVERI_CORE_ANALYSIS_GUARDS_H
#define VERYVERI_CORE_ANALYSIS_GUARDS_H

#include "core/verification/Task.h"
#include "mlir/Dialect/Func/IR/FuncOps.h"
#include "mlir/IR/BuiltinOps.h"
#include "mlir/IR/Value.h"

#include <string>
#include <vector>

namespace veryveri::analysis {

using verification::SourceRange;

/// Why one clause did or did not get guard evidence.
enum class GuardVerdict {
  /// A guard covers the clause and implies it.
  Confirmed,
  /// No guard on the required paths.
  Missing,
  /// A guard exists but does not imply the clause.
  Weaker,
  /// The guard logs instead of refusing; it protects nothing.
  NotRefusing,
  /// The guard or the protected value is reachable through control flow the
  /// analysis does not follow.
  Unsupported,
};

llvm::StringRef toString(GuardVerdict verdict);

struct GuardFinding {
  GuardVerdict verdict = GuardVerdict::Missing;
  /// "entry" or "exit", matching the clause kind.
  std::string kind;
  /// The clause as written in the source, for the report.
  std::string clause;
  SourceRange location;
  std::string reason;
};

struct GuardResult {
  /// True only when every entry and exit clause has confirmed evidence and no
  /// unsupported construct was met.
  bool confirmed = false;
  std::vector<GuardFinding> findings;
  /// Definedness conditions of the function's own arithmetic (division by
  /// zero, signed overflow).  They are not interface contracts, so a guard
  /// does not discharge them and they do not lower the level by themselves;
  /// they are stated as premises of the result, with their locations.
  std::vector<std::string> domainObligations;
  std::vector<std::string> gaps;
};

/// Confirms the guards of one function against its own `require`/`ensure`
/// clauses.
GuardResult analyzeGuards(mlir::func::FuncOp function);

/// True when `guard` implies `clause` syntactically: every conjunct of the
/// clause appears in the guard.  This is deliberately conservative — an
/// implication that is true but needs reasoning is not claimed here; the
/// caller reports the remaining obligation instead.
bool implies(mlir::Value guard, mlir::Value clause);

} // namespace veryveri::analysis

#endif // VERYVERI_CORE_ANALYSIS_GUARDS_H

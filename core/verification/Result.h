//===- Result.h - backend result protocol -----------------------*- C++ -*-===//
//
// A backend answers a task with a result.  The result says what was actually
// checked and how far the check reached; the core decides what that means for
// the claim.  Execution errors are recorded separately from analysis gaps so
// a broken checker can never look like an unresolved obligation.
//
//===----------------------------------------------------------------------===//

#ifndef VERYVERI_CORE_VERIFICATION_RESULT_H
#define VERYVERI_CORE_VERIFICATION_RESULT_H

#include "core/verification/Task.h"

#include <string>
#include <vector>

namespace veryveri::verification {

/// What the backend established.
enum class ResultKind {
  /// A checker accepted the obligation.  For logic tasks this means a kernel
  /// accepted the proof; the concrete level is taken from the backend plus the
  /// policy, never inferred from the mere absence of a counterexample.
  Proved,
  /// The checker completed a bounded exploration of the stated model.
  BoundedProved,
  /// The evidence is a source guard on the analysed paths.
  RuntimeChecked,
  /// The developer declared the contract and carries the responsibility; no
  /// checker ran, and the result is a premise for consumers rather than a
  /// conclusion about the implementation.
  Declared,
  /// A concrete counterexample exists inside the stated scope.
  Violated,
  /// The analysis could not reach a conclusion; the remaining obligation is
  /// reported instead of being dropped.
  Unknown,
  /// The exploration or proof did not finish (timeout, budget).
  Incomplete,
  /// The checker failed to run; this is never a claim about the program.
  ToolError,
};

llvm::StringRef toString(ResultKind kind);
std::optional<ResultKind> resultKindFromString(llvm::StringRef text);

struct Checker {
  std::string name;
  std::string version;
};

/// A file the result refers to, relative to the report directory.
struct Artifact {
  std::string role;
  std::string path;
  std::string digest;
};

/// Kernel-side facts, present when a proof was checked.
struct ProofFacts {
  std::string theorem;
  std::vector<std::string> axioms;
  std::vector<std::string> premises;
  std::vector<std::string> uncovered;
};

/// A finite range a bounded result actually explored for one value.
struct ValueBound {
  std::string variable;
  std::optional<int64_t> lower;
  std::optional<int64_t> upper;
};

/// Exploration facts, present when a bounded check completed or stopped.
struct ExplorationFacts {
  uint64_t exploredStates = 0;
  uint64_t exploredDepth = 0;
  std::string stopReason;
  /// A counterexample trajectory rendered back to source observations.
  std::vector<std::string> trace;
};

/// The remaining obligation when no conclusion was reached.
struct Obligation {
  std::string what;
  std::vector<SourceRange> locations;
  std::string reason;
};

/// One explicit trust boundary a result depends on.
struct TrustedScope {
  /// Source location of the declaration.
  std::string location;
  /// The contract the developer vouched for.
  std::string contract;
  /// "approved", "pending" or "stale" — the audit state at verification time.
  std::string auditStatus;
  /// Content digest the audit was granted for, so a later edit invalidates it.
  std::string digest;
  /// Why the scope exists, in the developer's words.
  std::string reason;
};

/// The verdict of one execution path that reaches the observation.  A claim
/// that goes through several branches or callees is reported path by path, so
/// the reader sees which branch is proved, which is refuted and which is open.
struct PathFinding {
  /// Human-readable description of the path, e.g. the branch taken.
  std::string description;
  /// "proved", "violated", "unknown" or "incomplete" for this path alone.
  std::string verdict;
  /// Path conditions taken as hypotheses, in the order they were met.
  std::vector<std::string> conditions;
  /// Callees whose bodies this path went through, outermost first.
  std::vector<std::string> callees;
};

struct BackendResult {
  std::string claimId;
  ResultKind kind = ResultKind::Unknown;
  Level level = Level::None;
  Checker checker;
  std::string scope;
  std::string completion;
  /// Per-path verdicts behind the claim's overall conclusion; empty when the
  /// claim has a single path.
  std::vector<PathFinding> paths;
  std::vector<Artifact> artifacts;
  std::optional<ProofFacts> proof;
  std::optional<ExplorationFacts> exploration;
  std::vector<Obligation> obligations;
  /// The finite ranges the exploration actually covered, present exactly when
  /// the result is a completed bounded check.  A caller inherits a bounded
  /// conclusion only inside these ranges; absence of the list means no bounded
  /// claim was made, never "unbounded".
  std::vector<ValueBound> bounds;
  /// Premises the result depends on, stated in the report next to the
  /// conclusion: the atomicity of the modelled operations, the fairness being
  /// the shared weak fairness, or the environment behaviour that was assumed.
  std::vector<std::string> assumptions;
  std::vector<std::string> coverageGaps;
  /// Set when an unsafe declaration was accepted as a premise.  Each scope says
  /// where it is, what it promises and how far its audit reached, because a
  /// trusted claim is only as good as the record of who accepted it.
  std::vector<TrustedScope> trustedScopes;
  /// Tool or execution errors, never conflated with analysis gaps.
  std::vector<std::string> errors;
};

llvm::json::Value toJSON(const BackendResult &result);
std::optional<BackendResult> resultFromJSON(const llvm::json::Value &value);

} // namespace veryveri::verification

#endif // VERYVERI_CORE_VERIFICATION_RESULT_H

//===- Task.h - verification task protocol ----------------------*- C++ -*-===//
//
// A task is what the core hands to a backend.  Every task carries the same
// header (claim identity, source and module digests, origin, domain, exit,
// dependencies, resource limits) and a payload that depends on the kind of
// judgment.  Backends read the task, resolve its references inside the module
// for this run, and return a Result that the core turns into evidence.
//
//===----------------------------------------------------------------------===//

#ifndef VERYVERI_CORE_VERIFICATION_TASK_H
#define VERYVERI_CORE_VERIFICATION_TASK_H

#include "llvm/ADT/StringRef.h"
#include "llvm/Support/JSON.h"

#include <cstdint>
#include <optional>
#include <string>
#include <vector>

namespace veryveri::verification {

/// The level a claim asks for, or the level a result actually reached.
/// `unsafe*` does not order against the others: it records who carries the
/// trust, not how strong the evidence is.
enum class Level {
  None,
  Proved,
  BoundedProved,
  RuntimeChecked,
  UnsafeProved,
  UnsafeBoundedProved,
};

llvm::StringRef toString(Level level);
std::optional<Level> levelFromString(llvm::StringRef text);

/// Engineering gate order.  `unsafe` levels do not participate.
unsigned strengthRank(Level level);

/// Half-open source range in a specific source snapshot.
struct SourceRange {
  std::string file;
  uint32_t startLine = 0;
  uint32_t startColumn = 0;
  uint32_t endLine = 0;
  uint32_t endColumn = 0;
};

enum class TaskKind { Logic, Temporal };

llvm::StringRef toString(TaskKind kind);

/// The exit a clause observes.
enum class ExitKind { Return, Reject, Exit };

llvm::StringRef toString(ExitKind kind);
std::optional<ExitKind> exitFromString(llvm::StringRef text);

struct ResourceLimits {
  /// Wall-clock budget for the whole task, in milliseconds.  A proof that takes
  /// minutes is still a proof, so the budget is generous rather than tight; but
  /// it is finite, because a run that never returns produces no report at all.
  /// Exhausting it is reported as `incomplete` with the budget named - never as
  /// a verdict on the claim.  `0` means no deadline, for a caller who asks.
  uint32_t timeoutMs = 300000;
  uint32_t maxStates = 100000;
  uint32_t maxDepth = 100;
};

struct TaskHeader {
  /// Stable identity of the claim inside the run: property, clause and path.
  std::string claimId;
  /// Content digests that make the result reproducible or detectable as stale.
  std::string sourceDigest;
  std::string moduleDigest;
  SourceRange origin;
  std::string domain;
  ExitKind exit = ExitKind::Return;
  /// Claim ids this task depends on; the effective level takes their minimum.
  std::vector<std::string> dependencies;
  ResourceLimits limits;
};

//===----------------------------------------------------------------------===//
// Payloads
//===----------------------------------------------------------------------===//

/// A logic obligation: prove `predicate` at the observation point, under the
/// entry conditions along the execution prefix, for the declared input domain.
/// A checkable summary of another claim, offered to a backend as a premise.
///
/// The core publishes a summary only for a claim a checker already accepted,
/// and offers it to a task whose function calls that function.  A backend may
/// then stand on the summary instead of re-deriving it by inlining; the claim
/// reference travels with the clause so the report can say which theorem a
/// conclusion used.
struct TheoremHint {
  std::string claimId;
  std::string function;
  std::string precondition;
  std::string postcondition;
};

struct LogicPayload {
  /// Fully qualified source symbol of the function whose body is analysed.
  std::string function;
  /// Reference to the clause a backend must prove.  It names the observation
  /// point (`ensure@<line>:<column>`) so a backend locates the operand in the
  /// module instead of re-parsing source text.
  std::string predicate;
  /// The clause as the developer wrote it, for the report.  It is never used
  /// to decide what to prove.
  std::string predicateText;
  /// Conditions accumulated along the execution prefix, in evaluation order.
  /// Each entry names the clause (`require@<line>:<column>`) so a backend
  /// locates it in the module instead of re-parsing source text.
  std::vector<std::string> entryConditions;
  /// The same conditions as the developer wrote them, for the report.
  std::vector<std::string> entryConditionTexts;
  /// Values that must exist before the observation point and their names.
  std::vector<std::string> observations;
  /// Accepted summaries of the functions this claim calls, offered as
  /// premises.  Empty when nothing was published for them.
  std::vector<TheoremHint> theorems;
};

/// A finite-state obligation: check `property` over the model built from the
/// declared operations, initial state and environment actions, under the
/// shared scheduling semantics.
struct TemporalPayload {
  std::string model;
  /// Informational pointer to the `vv.init` block; the backend reads that
  /// block from the module, so the initial state has exactly one source.
  std::string initial;
  std::vector<std::string> operations;
  std::vector<std::string> environmentActions;
  std::string property;
  /// Iteration bounds of the finite model handed to the checker.
  int64_t lowerBound = -8;
  int64_t upperBound = 8;
};

struct Task {
  TaskHeader header;
  TaskKind kind = TaskKind::Logic;
  std::optional<LogicPayload> logic;
  std::optional<TemporalPayload> temporal;
};

//===----------------------------------------------------------------------===//
// Serialization
//===----------------------------------------------------------------------===//

llvm::json::Value toJSON(const Task &task);

} // namespace veryveri::verification

#endif // VERYVERI_CORE_VERIFICATION_TASK_H

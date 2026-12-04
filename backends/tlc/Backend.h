//===- Backend.h - the TLC backend's check(task) -----------------*- C++-*-===//
//
// `check` reads the vv module and the temporal task, builds the TLA+ model from
// the declared operations, runs TLC inside the task's bounds and returns a
// result that follows the core's protocol.  Every result derived from the model
// carries the atomicity premise; nothing derived from an unmodelled construct
// is reported as checked.
//
//===----------------------------------------------------------------------===//

#ifndef VERYVERI_BACKENDS_TLC_BACKEND_H
#define VERYVERI_BACKENDS_TLC_BACKEND_H

#include "Model.h"

#include "core/verification/Result.h"
#include "core/verification/Task.h"

#include "llvm/ADT/StringRef.h"

#include "mlir/IR/BuiltinOps.h"

#include <cstdint>
#include <optional>
#include <string>
#include <vector>

namespace veryveri::tlc {

/// The temporal payload as the core writes it, plus the header fields the
/// backend needs for its budget and its report.
struct TemporalTask {
  std::string claimId;
  std::string modelName;
  std::string initial;
  std::vector<std::string> operations;
  std::vector<std::string> environmentActions;
  std::string property;
  int64_t lowerBound = -8;
  int64_t upperBound = 8;
  uint32_t timeoutMs = 15000;
  uint32_t maxStates = 100000;
  uint32_t maxDepth = 100;
  bool valid = false;
};

/// Reads the task JSON the core writes (`veryveri.task`, version 1).
std::optional<TemporalTask> parseTemporalTask(llvm::StringRef json,
                                             std::string &error);

struct Options {
  /// Directory the generated module, configuration and checker transcript are
  /// written to.
  std::string artifactDirectory = ".";
  std::string java = "java";
  /// Path to tla2tools.jar.
  std::string jar;
};

/// Checks one temporal task against the module it refers to.
///
/// `exploredBounds`, when given, receives the per-value finite range a bounded
/// conclusion covers.  It stays empty when the check produced no conclusion
/// (a counterexample, an unfinished exploration or a tool error), so an absent
/// list can never be read as "unbounded".
verification::BackendResult check(
    const TemporalTask &task, mlir::ModuleOp module, const Options &options,
    std::optional<std::vector<ValueBound>> *exploredBounds = nullptr);

} // namespace veryveri::tlc

#endif // VERYVERI_BACKENDS_TLC_BACKEND_H

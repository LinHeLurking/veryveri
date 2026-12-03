//===- Tlc.h - run TLC and interpret its output ------------------*- C++-*-===//
//
// The checker is an ordinary process.  This file runs it with the task's
// timeout, reads its transcript, and separates the four outcomes the protocol
// distinguishes: a completed exploration, a counterexample, an exploration that
// stopped (timeout or budget) and a checker that failed to run.
//
// A timeout or a truncated run is never a completed exploration: only the
// checker's own completion record makes a bounded result.
//
//===----------------------------------------------------------------------===//

#ifndef VERYVERI_BACKENDS_TLC_TLC_H
#define VERYVERI_BACKENDS_TLC_TLC_H

#include "llvm/ADT/StringRef.h"

#include <cstdint>
#include <map>
#include <string>
#include <vector>

namespace veryveri::tlc {

struct TlcInvocation {
  std::string java = "java";
  std::string jar;
  std::string workDirectory;
  std::string moduleName;
  std::string configName;
  uint32_t timeoutMs = 15000;
};

struct TlcRun {
  bool launched = false;
  bool timedOut = false;
  int exitCode = 0;
  std::string output;
  std::string error;
};

TlcRun runTlc(const TlcInvocation &invocation);

enum class TlcOutcome {
  Completed,  ///< the checker finished the exploration with no error
  Violated,   ///< the checker produced a counterexample
  Incomplete, ///< the run stopped before finishing (timeout, budget)
  ToolError,  ///< the checker did not run or its transcript is unusable
};

/// One state of a counterexample trajectory.
struct TlcTraceState {
  std::string label;  ///< raw label: an action name, `Stuttering`, ...
  std::string action; ///< the TLA+ action name, or `Initial predicate`
  std::vector<std::pair<std::string, std::string>> values; ///< var, value
};

struct TlcVerdict {
  TlcOutcome outcome = TlcOutcome::ToolError;
  std::string version;
  uint64_t generatedStates = 0;
  uint64_t distinctStates = 0;
  uint64_t depth = 0;
  bool hasCounts = false;
  bool hasDepth = false;
  /// Set for `Incomplete`: why the exploration stopped.
  std::string stopReason;
  /// Set for `Violated`: the checker's own headline.
  std::string violation;
  /// Set when the violation is the initial state itself: a zero-step
  /// counterexample, reported by TLC with its own message and no trace header.
  bool initialViolation = false;
  /// Set for `ToolError`.
  std::string error;
  std::vector<TlcTraceState> trace;
  /// 1-based state number the lasso returns to, 0 when absent.
  uint64_t loopBack = 0;
};

TlcVerdict parseTlcOutput(const TlcRun &run, uint32_t timeoutMs);

} // namespace veryveri::tlc

#endif // VERYVERI_BACKENDS_TLC_TLC_H

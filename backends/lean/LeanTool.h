//===- LeanTool.h - running the Lean 4 kernel ------------------*- C++ -*-===//
//
// The only source of `proved` is the kernel accepting the generated theorem in
// this run.  This file runs `lean` as a subprocess with a hard timeout, keeps
// its complete output as an artifact, and parses the two facts the result
// protocol needs: per-declaration diagnostics and `#print axioms` output.
//
//===----------------------------------------------------------------------===//

#ifndef VERYVERI_BACKENDS_LEAN_LEANTOOL_H
#define VERYVERI_BACKENDS_LEAN_LEANTOOL_H

#include "llvm/ADT/StringRef.h"
#include "llvm/Support/Error.h"

#include <cstdint>
#include <map>
#include <optional>
#include <string>
#include <vector>

namespace veryveri::lean {

/// One parsed diagnostic line (`file:line:col: severity: text`).
struct LeanMessage {
  uint32_t line = 0;
  uint32_t column = 0;
  std::string severity; // "error", "warning", "info"
  std::string text;
};

/// The kernel's axiom report for one `#print axioms <name>`.
struct AxiomReport {
  std::string name;
  bool reported = false;
  bool noAxioms = false;
  std::vector<std::string> axioms;

  bool usesSorry() const {
    for (const std::string &axiom : axioms)
      if (axiom == "sorryAx")
        return true;
    return false;
  }
};

struct LeanRun {
  bool started = false;
  bool timedOut = false;
  int exitCode = -1;
  std::string output;  // combined stdout and stderr, verbatim
  std::vector<LeanMessage> messages;
  std::map<std::string, AxiomReport> axioms;

  bool hasErrors() const;
  std::vector<const LeanMessage *> errors() const;
  /// Diagnostics whose line falls inside [start, end].
  std::vector<const LeanMessage *> errorsIn(uint32_t start, uint32_t end) const;
  const AxiomReport *axiomsOf(llvm::StringRef name) const;
};

class LeanTool {
public:
  static llvm::Expected<LeanTool> create(llvm::StringRef explicitPath,
                                         llvm::StringRef workDir);

  const std::string &path() const { return leanPath; }
  const std::string &version() const { return versionString; }

  /// Runs `lean <file>` and waits at most `timeoutMs`.
  llvm::Expected<LeanRun> run(llvm::StringRef file, uint32_t timeoutMs);

private:
  std::string leanPath;
  std::string versionString;
  std::string workDir;
};

/// Parses a captured Lean log.  Exposed for the `--diagnose-log` self-check:
/// the axiom/sorry gate must reject anything that was not a clean kernel
/// acceptance, and that property is tested against real logs.
LeanRun parseLeanOutput(llvm::StringRef output);

/// Allowed axioms for a `proved` result.  `sorryAx` is never allowed.
bool axiomsAllowed(const AxiomReport &report);

} // namespace veryveri::lean

#endif // VERYVERI_BACKENDS_LEAN_LEANTOOL_H

//===- Tlc.cpp - run TLC and interpret its output -------------------------===//

#include "Tlc.h"

#include "llvm/ADT/StringExtras.h"
#include "llvm/ADT/StringRef.h"
#include "llvm/Support/raw_ostream.h"

#include <cerrno>
#include <chrono>
#include <csignal>
#include <cstdlib>
#include <cstring>
#include <fcntl.h>
#include <sys/wait.h>
#include <thread>
#include <unistd.h>

namespace veryveri::tlc {
namespace {

std::string trim(llvm::StringRef text) {
  size_t begin = 0;
  size_t end = text.size();
  while (begin < end && (text[begin] == ' ' || text[begin] == '\t'))
    ++begin;
  while (end > begin && (text[end - 1] == ' ' || text[end - 1] == '\t' ||
                         text[end - 1] == '\r'))
    --end;
  return text.slice(begin, end).str();
}

bool startsWith(llvm::StringRef line, llvm::StringRef prefix) {
  return line.starts_with(prefix);
}

} // namespace

TlcRun runTlc(const TlcInvocation &invocation) {
  TlcRun run;

  std::vector<std::string> arguments;
  arguments.push_back(invocation.java);
  arguments.push_back("-XX:+UseParallelGC");
  arguments.push_back("-Xmx1g");
  // TLC extracts standard modules into java.io.tmpdir; concurrent JVMs must not
  // truncate one another's copy while SANY is parsing it.
  arguments.push_back("-Djava.io.tmpdir=" + invocation.workDirectory);
  arguments.push_back("-cp");
  arguments.push_back(invocation.jar);
  arguments.push_back("tlc2.TLC");
  arguments.push_back("-workers");
  arguments.push_back("1");
  arguments.push_back("-config");
  arguments.push_back(invocation.configName);
  arguments.push_back(invocation.moduleName);

  // The child's stdout and stderr go to one file in the work directory: TLC
  // splits its transcript between the two and the counterexample can be on
  // either side.
  std::string logPath = invocation.workDirectory + "/tlc.log";
  std::vector<char *> argv;
  for (std::string &argument : arguments)
    argv.push_back(const_cast<char *>(argument.c_str()));
  argv.push_back(nullptr);

  pid_t pid = fork();
  if (pid < 0) {
    run.error = std::string("cannot start the checker process: ") +
                std::strerror(errno);
    return run;
  }
  if (pid == 0) {
    if (chdir(invocation.workDirectory.c_str()) != 0)
      _exit(126);
    int descriptor =
        open(logPath.c_str(), O_CREAT | O_WRONLY | O_TRUNC, 0644);
    if (descriptor < 0)
      _exit(126);
    if (dup2(descriptor, STDOUT_FILENO) < 0 ||
        dup2(descriptor, STDERR_FILENO) < 0)
      _exit(126);
    close(descriptor);
    execvp(argv[0], argv.data());
    _exit(127);
  }

  run.launched = true;
  const auto start = std::chrono::steady_clock::now();
  int status = 0;
  bool reaped = false;
  while (true) {
    pid_t result = waitpid(pid, &status, WNOHANG);
    if (result == pid) {
      reaped = true;
      break;
    }
    if (result < 0) {
      run.error = std::string("lost the checker process: ") +
                  std::strerror(errno);
      break;
    }
    auto elapsed = std::chrono::duration_cast<std::chrono::milliseconds>(
                       std::chrono::steady_clock::now() - start)
                       .count();
    if (invocation.timeoutMs > 0 &&
        elapsed >= static_cast<long long>(invocation.timeoutMs)) {
      kill(pid, SIGKILL);
      waitpid(pid, &status, 0);
      run.timedOut = true;
      reaped = true;
      break;
    }
    std::this_thread::sleep_for(std::chrono::milliseconds(2));
  }

  if (reaped && !run.timedOut) {
    if (WIFEXITED(status))
      run.exitCode = WEXITSTATUS(status);
    else if (WIFSIGNALED(status)) {
      run.exitCode = 128 + WTERMSIG(status);
      run.error = "the checker was killed by signal " +
                  std::to_string(WTERMSIG(status));
    }
    if (run.exitCode == 127)
      run.error = "cannot execute \"" + invocation.java + "\"";
  }

  {
    std::string contents;
    if (FILE *file = std::fopen(logPath.c_str(), "rb")) {
      char buffer[65536];
      size_t read = 0;
      while ((read = std::fread(buffer, 1, sizeof(buffer), file)) > 0)
        contents.append(buffer, read);
      std::fclose(file);
    }
    run.output = std::move(contents);
  }
  return run;
}

namespace {

/// Parses "12 states generated, 7 distinct states found" anywhere in a line.
bool parseCounts(llvm::StringRef line, uint64_t &generated,
                 uint64_t &distinct) {
  size_t marker = line.find(" states generated, ");
  if (marker == llvm::StringRef::npos)
    return false;
  llvm::StringRef before = line.take_front(marker);
  // The number may be preceded by "Progress(3) at ...: " or be the first token.
  size_t start = before.find_last_of(" :");
  llvm::StringRef generatedText =
      start == llvm::StringRef::npos ? before : before.drop_front(start + 1);
  llvm::StringRef rest = line.drop_front(marker + 18);
  size_t end = rest.find(" distinct states found");
  if (end == llvm::StringRef::npos)
    return false;
  uint64_t parsedGenerated = 0;
  uint64_t parsedDistinct = 0;
  if (generatedText.trim().getAsInteger(10, parsedGenerated))
    return false;
  if (rest.take_front(end).trim().getAsInteger(10, parsedDistinct))
    return false;
  generated = parsedGenerated;
  distinct = parsedDistinct;
  return true;
}

/// The first line the checker used to report a failure, for a tool error.
std::string firstErrorLine(llvm::StringRef output) {
  for (llvm::StringRef line : llvm::split(output, '\n')) {
    llvm::StringRef stripped = line.ltrim();
    if (stripped.starts_with("Error:") || stripped.starts_with("Exception") ||
        stripped.contains("Exception in thread"))
      return trim(stripped);
  }
  return {};
}

/// Parses the counterexample trajectory.  TLC prints it either after
/// "The behavior up to this point is:" (a safety violation) or after
/// "The following behavior constitutes a counter-example:" (a temporal one);
/// both are made of `State <n>: <label>` blocks followed by `/\ name = value`
/// lines.
void parseTrace(llvm::StringRef output, TlcVerdict &verdict) {
  TlcTraceState *current = nullptr;
  llvm::SmallVector<TlcTraceState, 16> states;

  llvm::SmallVector<llvm::StringRef, 512> lines;
  output.split(lines, '\n', /*MaxSplit=*/-1, /*KeepEmpty=*/true);
  for (llvm::StringRef line : lines) {
    llvm::StringRef text = line;
    if (text.contains("Back to state")) {
      llvm::StringRef rest = text.split("Back to state").second;
      uint64_t number = 0;
      llvm::StringRef numberText = rest.trim().take_until([](char character) {
        return character < '0' || character > '9';
      });
      if (!numberText.trim().getAsInteger(10, number))
        verdict.loopBack = number;
      continue;
    }
    if (text.starts_with("State ")) {
      size_t colon = text.find(": ");
      if (colon == llvm::StringRef::npos)
        continue;
      llvm::StringRef numberText = text.slice(6, colon);
      uint64_t number = 0;
      if (numberText.getAsInteger(10, number))
        continue;
      TlcTraceState state;
      state.label = trim(text.drop_front(colon + 2));
      llvm::StringRef label = state.label;
      // "<transfer line 6, col 13 to line 6, col 63 of module Ledger>" carries
      // the action name between the angle brackets.
      if (label.starts_with("<") && label.contains(">")) {
        llvm::StringRef inner = label.slice(1, label.find('>'));
        state.action = inner.take_until([](char character) {
                           return character == ' ' || character == '\t';
                         }).str();
      } else {
        state.action = state.label;
      }
      if (state.action == "Stuttering")
        state.action = "Stuttering";
      states.push_back(state);
      current = &states.back();
      continue;
    }
    if (!current)
      continue;
    llvm::StringRef stripped = text.ltrim();
    if (!stripped.starts_with("/\\"))
      continue;
    llvm::StringRef assignment = stripped.drop_front(2);
    size_t equals = assignment.find(" = ");
    if (equals == llvm::StringRef::npos)
      continue;
    std::string name = trim(assignment.slice(0, equals));
    std::string value = trim(assignment.drop_front(equals + 3));
    current->values.emplace_back(std::move(name), std::move(value));
  }
  verdict.trace.assign(states.begin(), states.end());
}

/// Parses the trace of a zero-step counterexample.  TLC reports it as
/// "Error: Invariant I is violated by the initial state:" followed directly by
/// the state's variable values, without a "State 1:" header.
void parseInitialTrace(llvm::StringRef output, TlcVerdict &verdict) {
  llvm::SmallVector<llvm::StringRef, 512> lines;
  output.split(lines, '\n', /*MaxSplit=*/-1, /*KeepEmpty=*/true);
  bool afterMarker = false;
  TlcTraceState state;
  state.label = "<Initial predicate>";
  state.action = "Initial predicate";
  for (llvm::StringRef line : lines) {
    llvm::StringRef text = line.ltrim();
    if (!afterMarker) {
      if (text.contains("is violated by the initial state"))
        afterMarker = true;
      continue;
    }
    if (!text.starts_with("/\\")) {
      if (!state.values.empty())
        break;
      continue;
    }
    llvm::StringRef assignment = text.drop_front(2);
    size_t equals = assignment.find(" = ");
    if (equals == llvm::StringRef::npos)
      continue;
    state.values.emplace_back(trim(assignment.take_front(equals)),
                              trim(assignment.drop_front(equals + 3)));
  }
  verdict.initialViolation = true;
  if (!state.values.empty() || afterMarker)
    verdict.trace.push_back(std::move(state));
}

} // namespace

TlcVerdict parseTlcOutput(const TlcRun &run, uint32_t timeoutMs) {
  TlcVerdict verdict;
  llvm::StringRef output = run.output;

  for (llvm::StringRef line : llvm::split(output, '\n')) {
    if (verdict.version.empty()) {
      size_t marker = line.find("TLC2 Version ");
      if (marker == llvm::StringRef::npos)
        marker = line.find("TLC Version ");
      if (marker != llvm::StringRef::npos) {
        llvm::StringRef rest = line.drop_front(marker);
        rest = rest.split("Version ").second;
        verdict.version = rest.take_until([](char character) {
                            return character == ' ' || character == '\t' ||
                                   character == '\r';
                          }).str();
      }
    }
    uint64_t generated = 0;
    uint64_t distinct = 0;
    if (parseCounts(line, generated, distinct)) {
      verdict.generatedStates = generated;
      verdict.distinctStates = distinct;
      verdict.hasCounts = true;
    }
    if (line.contains("depth of the complete state graph search is ")) {
      llvm::StringRef rest =
          line.split("depth of the complete state graph search is ").second;
      llvm::StringRef digits = rest.trim().take_while(
          [](char character) { return character >= '0' && character <= '9'; });
      uint64_t depth = 0;
      if (!digits.empty() && !digits.getAsInteger(10, depth)) {
        verdict.depth = depth;
        verdict.hasDepth = true;
      }
    }
  }

  const bool completed =
      output.contains("Model checking completed. No error has been found.");
  const bool initialViolation =
      output.contains("Error: Invariant ") &&
      output.contains("is violated by the initial state");
  const bool invariantViolation =
      output.contains("Error: Invariant ") &&
      (output.contains(" is violated.") || initialViolation);
  const bool propertyViolation =
      output.contains("Temporal properties were violated.") ||
      (output.contains("Error: Property ") && output.contains(" is violated."));
  const bool deadlock = output.contains("Error: Deadlock reached.");
  const bool checkerFailure =
      output.contains("TLC threw an unexpected exception") ||
      output.contains("ConfigFileException") ||
      output.contains("Parsing or semantic analysis failed") ||
      output.contains("Fatal error") || output.contains("Error: Cannot ") ||
      output.contains("Exception in thread");

  if (!run.launched) {
    verdict.outcome = TlcOutcome::ToolError;
    verdict.error = run.error.empty() ? "the checker could not be started"
                                      : run.error;
    return verdict;
  }
  if (run.timedOut) {
    verdict.outcome = TlcOutcome::Incomplete;
    verdict.stopReason =
        "the checker did not finish within the task's timeout of " +
        std::to_string(timeoutMs) +
        " ms; the exploration was killed, so no claim is made about the "
        "unexplored part of the model";
    if (verdict.hasCounts)
      verdict.stopReason += " (partial run: " +
                            std::to_string(verdict.generatedStates) +
                            " states generated, " +
                            std::to_string(verdict.distinctStates) +
                            " distinct)";
    return verdict;
  }
  if (invariantViolation || propertyViolation) {
    verdict.outcome = TlcOutcome::Violated;
    if (invariantViolation) {
      llvm::StringRef rest =
          output.split("Error: Invariant ").second;
      std::string name = rest.take_until([](char character) {
                            return character == ' ' || character == '\r' ||
                                   character == '\n';
                          }).str();
      if (initialViolation) {
        verdict.violation =
            "invariant " + name + " is violated by the initial state";
        parseInitialTrace(output, verdict);
        return verdict;
      }
      verdict.violation = "invariant " + name + " is violated";
    } else {
      verdict.violation = "the temporal property is violated";
    }
    parseTrace(output, verdict);
    return verdict;
  }
  if (deadlock) {
    // The generated configuration disables deadlock checking: a state with no
    // enabled operation is quiescence in this model, judged by the temporal
    // goals.  Seeing one means the run did not follow the configuration, so the
    // exploration is reported as unfinished rather than as a claim.
    verdict.outcome = TlcOutcome::Incomplete;
    verdict.stopReason =
        "the checker reported a deadlock although the generated configuration "
        "disables deadlock checking; the exploration stopped before it covered "
        "the model";
    return verdict;
  }
  if (checkerFailure || run.exitCode != 0) {
    verdict.outcome = TlcOutcome::ToolError;
    if (!run.error.empty())
      verdict.error = run.error;
    else if (checkerFailure)
      verdict.error = "the checker reported a failure to run: " +
                      firstErrorLine(output);
    else
      verdict.error = "the checker exited with code " +
                      std::to_string(run.exitCode) +
                      (firstErrorLine(output).empty()
                           ? ""
                           : ": " + firstErrorLine(output));
    return verdict;
  }
  if (!completed) {
    verdict.outcome = TlcOutcome::Incomplete;
    verdict.stopReason = firstErrorLine(output);
    if (verdict.stopReason.empty())
      verdict.stopReason = "the checker stopped without completing the "
                           "exploration";
    return verdict;
  }
  verdict.outcome = TlcOutcome::Completed;
  return verdict;
}

} // namespace veryveri::tlc

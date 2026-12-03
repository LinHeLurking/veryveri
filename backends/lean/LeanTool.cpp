//===- LeanTool.cpp - running the Lean 4 kernel ---------------------------===//

#include "LeanTool.h"

#include "llvm/ADT/SmallString.h"
#include "llvm/ADT/StringExtras.h"
#include "llvm/Support/FileSystem.h"
#include "llvm/Support/MemoryBuffer.h"
#include "llvm/Support/Path.h"
#include "llvm/Support/Program.h"
#include "llvm/Support/raw_ostream.h"

#include <algorithm>
#include <cstdlib>
#include <cstring>

using namespace llvm;

namespace veryveri::lean {

bool LeanRun::hasErrors() const { return !errors().empty(); }

std::vector<const LeanMessage *> LeanRun::errors() const {
  std::vector<const LeanMessage *> result;
  for (const LeanMessage &message : messages)
    if (message.severity == "error")
      result.push_back(&message);
  return result;
}

std::vector<const LeanMessage *> LeanRun::errorsIn(uint32_t start,
                                                   uint32_t end) const {
  std::vector<const LeanMessage *> result;
  for (const LeanMessage &message : messages)
    if (message.severity == "error" && message.line >= start &&
        message.line <= end)
      result.push_back(&message);
  return result;
}

const AxiomReport *LeanRun::axiomsOf(StringRef name) const {
  auto it = axioms.find(name.str());
  return it == axioms.end() ? nullptr : &it->second;
}

namespace {

/// Recognises the diagnostics Lean prints on the left margin.  Lean prints
/// `<file>:<line>:<col>: <severity>: <text>` for located diagnostics and
/// `<file>:<line>:<col>: <severity>(<name>): <text>` for some elaborator
/// errors; both are covered by splitting on the first two `: ` separators.
void parseDiagnostic(StringRef line, LeanRun &run) {
  // Find `:<digits>:<digits>: ` near the start; the file part may itself
  // contain colons, so scan for the pattern instead of splitting blindly.
  size_t length = line.size();
  for (size_t i = 0; i + 2 < length; ++i) {
    if (line[i] != ':' || !isDigit(line[i + 1]))
      continue;
    size_t j = i + 1;
    while (j < length && isDigit(line[j]))
      ++j;
    if (j >= length || line[j] != ':')
      continue;
    size_t k = j + 1;
    while (k < length && isDigit(line[k]))
      ++k;
    if (k >= length || line[k] != ':' || k + 1 >= length || line[k + 1] != ' ')
      continue;
    uint32_t lineNumber = 0;
    if (line.slice(i + 1, j).getAsInteger(10, lineNumber))
      return;
    uint32_t column = 0;
    if (line.slice(j + 1, k).getAsInteger(10, column))
      return;
    StringRef rest = line.drop_front(k + 2).ltrim();
    StringRef severity;
    if (rest.consume_front("error"))
      severity = "error";
    else if (rest.consume_front("warning"))
      severity = "warning";
    else if (rest.consume_front("info"))
      severity = "info";
    else
      return;
    // The severity word can carry a parenthesised kind, e.g.
    // `error(lean.unknownIdentifier): ...`.
    if (rest.starts_with("(")) {
      size_t close = rest.find(')');
      if (close != StringRef::npos)
        rest = rest.drop_front(close + 1);
    }
    StringRef text = rest.ltrim(": ").rtrim();
    LeanMessage message;
    message.line = lineNumber;
    message.column = column;
    message.severity = severity.str();
    message.text = text.str();
    run.messages.push_back(std::move(message));
    return;
  }
}

/// `'name' depends on axioms: [a, b]` or `'name' does not depend on any axioms`
void parseAxiomLine(StringRef line, LeanRun &run) {
  StringRef rest = line.trim();
  if (!rest.consume_front("'"))
    return;
  size_t quote = rest.find('\'');
  if (quote == StringRef::npos)
    return;
  std::string name = rest.take_front(quote).str();
  rest = rest.drop_front(quote + 1).ltrim();
  AxiomReport &report = run.axioms[name];
  report.name = name;
  report.reported = true;
  if (rest.consume_front("does not depend on any axioms")) {
    report.noAxioms = true;
    return;
  }
  if (!rest.consume_front("depends on axioms:"))
    return;
  StringRef list = rest.trim();
  list.consume_front("[");
  list.consume_back("]");
  SmallVector<StringRef> parts;
  list.split(parts, ',');
  for (StringRef part : parts) {
    part = part.trim();
    if (!part.empty())
      report.axioms.push_back(part.str());
  }
  std::sort(report.axioms.begin(), report.axioms.end());
}

} // namespace

LeanRun parseLeanOutput(StringRef output) {
  LeanRun run;
  run.output = output.str();
  SmallVector<StringRef> lines;
  output.split(lines, '\n');
  for (StringRef line : lines) {
    parseAxiomLine(line, run);
    parseDiagnostic(line, run);
  }
  return run;
}

bool axiomsAllowed(const AxiomReport &report) {
  if (!report.reported || report.usesSorry())
    return false;
  for (const std::string &axiom : report.axioms)
    if (axiom != "propext" && axiom != "Quot.sound" &&
        axiom != "Classical.choice")
      return false;
  return true;
}

Expected<LeanTool> LeanTool::create(StringRef explicitPath, StringRef workDir) {
  LeanTool tool;
  tool.workDir = workDir.str();

  std::string candidate = explicitPath.str();
  if (candidate.empty())
    candidate = "lean";
  std::string resolved;
  if (llvm::ErrorOr<std::string> found = sys::findProgramByName(candidate))
    resolved = *found;
  if (resolved.empty() && sys::fs::exists(candidate))
    resolved = candidate;
  if (resolved.empty())
    return createStringError(inconvertibleErrorCode(),
                             "cannot find the Lean executable '" + candidate +
                                 "' on PATH; pass --lean <path>");
  tool.leanPath = resolved;

  SmallString<128> versionOut, versionErr;
  int fd = -1;
  if (std::error_code ec = sys::fs::createTemporaryFile(
          "vv-lean-version", "out", fd, versionOut))
    return createStringError(ec, "cannot create a temporary file");
  sys::fs::closeFile(fd);
  if (std::error_code ec = sys::fs::createTemporaryFile(
          "vv-lean-version", "err", fd, versionErr))
    return createStringError(ec, "cannot create a temporary file");
  sys::fs::closeFile(fd);

  std::optional<StringRef> redirects[3] = {std::nullopt,
                                           StringRef(versionOut),
                                           StringRef(versionErr)};
  std::string errorMessage;

  // `lean` on PATH is usually a toolchain manager's proxy, which resolves the
  // toolchain again on every call.  A claim needs several kernel runs under one
  // task deadline, so ask once where the toolchain lives and run its own binary
  // from then on.  If the question cannot be answered, keep the path we found.
  {
    SmallVector<StringRef> prefixArgs{tool.leanPath, "--print-prefix"};
    int prefixExit =
        sys::ExecuteAndWait(tool.leanPath, prefixArgs, std::nullopt, redirects,
                            /*SecondsToWait=*/30, /*MemoryLimit=*/0,
                            &errorMessage);
    if (prefixExit == 0) {
      if (auto prefixBuffer = MemoryBuffer::getFile(versionOut)) {
        SmallString<256> direct((*prefixBuffer)->getBuffer().trim());
        if (!direct.empty()) {
          sys::path::append(direct, "bin", "lean");
          if (sys::fs::can_execute(direct))
            tool.leanPath = std::string(direct);
        }
      }
    }
    errorMessage.clear();
  }

  // `lean --version` both proves the tool runs and gives the checker version
  // recorded in every result.
  SmallVector<StringRef> args{tool.leanPath, "--version"};
  int exitCode = sys::ExecuteAndWait(tool.leanPath, args, std::nullopt,
                                     redirects, /*SecondsToWait=*/30,
                                     /*MemoryLimit=*/0, &errorMessage);
  if (exitCode != 0)
    return createStringError(
        inconvertibleErrorCode(),
        "lean --version failed (exit " + std::to_string(exitCode) + ")" +
            (errorMessage.empty() ? "" : ": " + errorMessage));

  auto versionBuffer = MemoryBuffer::getFile(versionOut);
  std::string version =
      versionBuffer ? (*versionBuffer)->getBuffer().trim().str() : "unknown";
  // Keep the human-readable part only: the commit hash is not useful in the
  // report and makes results differ between otherwise identical toolchains.
  StringRef versionRef(version);
  if (versionRef.starts_with("Lean (version ")) {
    versionRef = versionRef.drop_front(strlen("Lean (version "));
    // Keep `Lean <version>`: the build triple and commit are recorded in the
    // proof log, the report only needs the pinned version.
    size_t comma = versionRef.find(',');
    if (comma != StringRef::npos)
      versionRef = versionRef.take_front(comma);
    tool.versionString = "Lean " + versionRef.trim().str();
  } else {
    tool.versionString = version;
  }
  sys::fs::remove(versionOut);
  sys::fs::remove(versionErr);
  return tool;
}

Expected<LeanRun> LeanTool::run(StringRef file, uint32_t timeoutMs) {
  SmallString<128> outPath(workDir);
  sys::path::append(outPath, sys::path::filename(file) + ".stdout");
  SmallString<128> errPath(workDir);
  sys::path::append(errPath, sys::path::filename(file) + ".stderr");

  std::optional<StringRef> redirects[3] = {std::nullopt, StringRef(outPath),
                                           StringRef(errPath)};
  SmallVector<StringRef> args{leanPath, "-j1", file};
  std::string errorMessage;
  uint32_t seconds = std::max<uint32_t>(1, (timeoutMs + 999) / 1000);
  int exitCode = sys::ExecuteAndWait(leanPath, args, std::nullopt, redirects,
                                     seconds, /*MemoryLimit=*/0, &errorMessage);

  LeanRun run;
  if (exitCode == -2) {
    run.timedOut = true;
    run.started = true;
    run.output = "lean exceeded the " + std::to_string(seconds) +
                 "s timeout while checking " + file.str();
    return run;
  }
  if (exitCode == -1) {
    return createStringError(inconvertibleErrorCode(),
                             "cannot execute lean: " + errorMessage);
  }

  std::string combined;
  if (auto buffer = MemoryBuffer::getFile(outPath))
    combined += (*buffer)->getBuffer().str();
  else
    return createStringError(inconvertibleErrorCode(),
                             "cannot read lean stdout");
  if (auto buffer = MemoryBuffer::getFile(errPath))
    combined += (*buffer)->getBuffer().str();

  run = parseLeanOutput(combined);
  run.started = true;
  run.exitCode = exitCode;
  return run;
}

} // namespace veryveri::lean

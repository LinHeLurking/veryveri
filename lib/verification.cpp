//===- verification.cpp - C++ verification test runtime ------------------===//

#include "veryveri/verification.h"

#include "llvm/ADT/SmallString.h"
#include "llvm/ADT/StringRef.h"
#include "llvm/Support/FileSystem.h"
#include "llvm/Support/JSON.h"
#include "llvm/Support/MemoryBuffer.h"
#include "llvm/Support/Path.h"
#include "llvm/Support/Process.h"
#include "llvm/Support/Program.h"
#include "llvm/Support/raw_os_ostream.h"
#include "llvm/Support/raw_ostream.h"

#include <cstdlib>
#include <set>

using namespace llvm;

namespace veryveri {

Registry &Registry::instance() {
  static Registry registry;
  return registry;
}

void Registry::add(const PropertyRegistration &registration) {
  registrations_.push_back(registration);
}

const std::vector<PropertyRegistration> &Registry::registrations() const {
  return registrations_;
}

void require(bool holds, const char *text, const char *file, unsigned line) {
  // Property bodies are analysed, not executed.  If one is called directly the
  // clause still has to behave predictably: record it and keep going, so a
  // raised condition is never silently treated as a passing check.
  if (!holds)
    errs() << "veryveri: requirement failed at " << file << ':' << line << ": "
           << text << '\n';
}

void ensure(bool holds, const char *text, const char *file, unsigned line) {
  if (!holds)
    errs() << "veryveri: postcondition failed at " << file << ':' << line << ": "
           << text << '\n';
}

void ensureOnReject(bool holds, const char *text, const char *file,
                    unsigned line) {
  if (!holds)
    errs() << "veryveri: reject postcondition failed at " << file << ':'
           << line << ": " << text << '\n';
}

static std::string environment(const char *name) {
  if (const char *value = std::getenv(name))
    return value;
  return {};
}

/// Splits a configured command line into arguments.
///
/// A checker is a command, not a path: `VERYVERI_VERIFY="veryveri-verify
/// --logic-backend veryveri-lean"` is the ordinary case for a project that
/// uses two backends.  Splitting on whitespace keeps that usable without
/// pretending to implement shell quoting.
static SmallVector<std::string> splitCommand(const std::string &command) {
  SmallVector<std::string> parts;
  std::string current;
  for (char character : command) {
    if (character == ' ' || character == '\t') {
      if (!current.empty())
        parts.push_back(std::move(current));
      current.clear();
      continue;
    }
    current.push_back(character);
  }
  if (!current.empty())
    parts.push_back(std::move(current));
  return parts;
}

/// Runs a command with the given arguments and reports failure to the user.
static int runCommand(StringRef program, ArrayRef<StringRef> arguments,
                      StringRef what, raw_ostream &errors) {
  if (program.empty()) {
    errors << "veryveri: no " << what << " was configured\n";
    return 2;
  }
  // ExecuteAndWait takes the argv[0] first; the caller passes only the
  // operands so both the configured path and its arguments stay explicit.
  SmallVector<StringRef> argv;
  argv.push_back(program);
  argv.append(arguments.begin(), arguments.end());

  std::string message;
  int exitCode = sys::ExecuteAndWait(program, argv, std::nullopt, {}, 0, 0,
                                     &message);
  if (exitCode < 0) {
    errors << "veryveri: " << what << " could not be started: " << message
           << '\n';
    return 2;
  }
  return exitCode;
}

int run(int argc, char **argv, const RunOptions &options) {
  (void)argc;
  (void)argv;

  // A caller may capture the report; otherwise it goes to the usual streams.
  std::unique_ptr<raw_os_ostream> captured;
  raw_ostream *outStream = &outs();
  if (options.out) {
    captured = std::make_unique<raw_os_ostream>(*options.out);
    outStream = captured.get();
  }
  raw_ostream &out = *outStream;
  raw_ostream &errors = *outStream;

  const std::vector<PropertyRegistration> &registrations =
      Registry::instance().registrations();
  if (registrations.empty()) {
    errors << "veryveri: no verification properties were registered\n";
    return 2;
  }

  std::string reportDir = options.reportDir;
  sys::fs::create_directories(reportDir);

  std::string modulePath = options.modulePath;
  if (modulePath.empty())
    modulePath = reportDir + "/module.mlir";

  // 1. Lower the registered translation units to the shared IR.
  std::string frontend = options.frontendCommand.empty()
                             ? environment("VERYVERI_FRONTEND")
                             : options.frontendCommand;
  if (!frontend.empty()) {
    std::set<std::string> files;
    for (const PropertyRegistration &registration : registrations)
      files.insert(registration.file);

    SmallVector<std::string> storage;
    storage.push_back("--compile-db");
    storage.push_back(options.compileDb);
    storage.push_back("--out");
    storage.push_back(modulePath);
    for (const std::string &file : files) {
      storage.push_back("--source");
      storage.push_back(file);
    }
    SmallVector<StringRef> arguments;
    for (const std::string &argument : storage)
      arguments.push_back(argument);

    SmallVector<std::string> frontendParts = splitCommand(frontend);
    if (frontendParts.empty()) {
      errors << "veryveri: the configured frontend is empty\n";
      return 2;
    }
    std::string frontendProgram = frontendParts.front();
    SmallVector<StringRef> frontendArguments;
    for (size_t index = 1; index < frontendParts.size(); ++index)
      frontendArguments.push_back(frontendParts[index]);
    frontendArguments.append(arguments.begin(), arguments.end());
    int status = runCommand(frontendProgram, frontendArguments, "frontend", errors);
    if (status != 0) {
      errors << "veryveri: the frontend did not produce the shared IR\n";
      return 2;
    }
  } else if (!sys::fs::exists(modulePath)) {
    errors << "veryveri: no frontend was configured and " << modulePath
           << " does not exist\n";
    return 2;
  }

  // 2. Check every claim in that IR.
  std::string verify = options.verifyCommand.empty()
                           ? environment("VERYVERI_VERIFY")
                           : options.verifyCommand;
  {
    SmallVector<StringRef> arguments;
    arguments.push_back(modulePath);
    arguments.push_back("--out");
    arguments.push_back(reportDir);
    SmallVector<std::string> verifyParts = splitCommand(verify);
    if (verifyParts.empty()) {
      errors << "veryveri: the configured verification driver is empty\n";
      return 2;
    }
    std::string verifyProgram = verifyParts.front();
    SmallVector<StringRef> verifyArguments;
    for (size_t index = 1; index < verifyParts.size(); ++index)
      verifyArguments.push_back(verifyParts[index]);
    verifyArguments.append(arguments.begin(), arguments.end());
    int status =
        runCommand(verifyProgram, verifyArguments, "verification driver", errors);
    // The driver returns 1 for failed claims and 2 for a broken run; both are
    // reported to the caller, but only 2 means the run never happened.
    if (status == 2)
      return 2;
  }

  bool verbose = options.verbose ||
                 std::getenv("VERYVERI_VERBOSE") != nullptr;

  // 3. Present the report, one line per claim, in registration order.
  std::string reportPath = reportDir + "/report.json";
  auto buffer = MemoryBuffer::getFile(reportPath);
  if (!buffer) {
    errors << "veryveri: the verification driver wrote no report at "
           << reportPath << '\n';
    return 2;
  }
  auto parsed = json::parse((*buffer)->getBuffer());
  if (!parsed) {
    errors << "veryveri: the report is not valid JSON\n";
    return 2;
  }
  auto *object = parsed->getAsObject();
  auto *claims = object ? object->getArray("claims") : nullptr;
  if (!claims) {
    errors << "veryveri: the report has no claims\n";
    return 2;
  }

  bool failed = false;
  for (const json::Value &claim : *claims) {
    auto *entry = claim.getAsObject();
    if (!entry)
      continue;
    StringRef policy = entry->getString("policy_result").value_or("unknown");
    bool passed = policy == "satisfied" || policy == "accepted_with_downgrade" ||
                  policy == "unsafe";
    failed |= !passed;

    out << (passed ? "[  PASSED  ] " : "[  FAILED  ] ")
        << entry->getString("claim_id").value_or("(unnamed claim)") << "  "
        << policy;
    if (auto target = entry->getString("target_level"))
      out << "  target=" << *target;
    if (auto effective = entry->getString("effective_level"))
      out << "  effective=" << *effective;
    out << '\n';

    // A reader deciding whether to trust a verdict needs the same facts the
    // report holds: where the claim lives, which paths were decided, what the
    // conclusion rests on and which boundaries it trusts.  Failures always
    // show it; a passing claim shows it too when the run asked for detail.
    bool detail = verbose || !passed;
    if (detail) {
      if (auto scope = entry->getString("scope"); scope && !scope->empty())
        out << "           scope: " << *scope << '\n';
      if (auto *paths = entry->getArray("paths"))
        for (const json::Value &path : *paths) {
          auto *finding = path.getAsObject();
          if (!finding)
            continue;
          out << "           path " << finding->getString("verdict").value_or("?")
              << ": " << finding->getString("description").value_or("") << '\n';
          if (auto *callees = finding->getArray("callees")) {
            std::string chain;
            for (const json::Value &callee : *callees)
              if (auto name = callee.getAsString()) {
                if (!chain.empty())
                  chain += " -> ";
                chain += name->str();
              }
            if (!chain.empty())
              out << "             through: " << chain << '\n';
          }
        }
      // What a call needed from the path that reached it: the callee's clause
      // with the arguments substituted, and whether the caller established it.
      if (auto *sites = entry->getArray("call_sites"))
        for (const json::Value &site : *sites) {
          auto *fact = site.getAsObject();
          if (!fact)
            continue;
          out << "           call " << fact->getString("callee").value_or("?")
              << " at line " << fact->getInteger("line").value_or(0) << ": ";
          if (fact->getBoolean("established").value_or(false))
            out << "premise established";
          else
            out << "premise not established: "
                << fact->getString("reason").value_or("");
          if (auto *guarantees = fact->getArray("guarantees"))
            for (const json::Value &guarantee : *guarantees)
              if (auto text = guarantee.getAsString())
                out << "\n             guarantees: " << *text;
          out << '\n';
        }
      if (auto *assumptions = entry->getArray("assumptions"))
        for (const json::Value &assumption : *assumptions)
          if (auto text = assumption.getAsString())
            out << "           assumes: " << *text << '\n';
      if (auto *risks = entry->getArray("risk_paths"))
        for (const json::Value &risk : *risks)
          if (auto text = risk.getAsString())
            out << "           trusts: " << *text << '\n';
    }

    if (auto *gaps = entry->getArray("coverage_gaps"))
      for (const json::Value &gap : *gaps)
        if (auto text = gap.getAsString())
          out << "           gap: " << *text << '\n';
    if (auto *obligations = entry->getArray("obligations"))
      for (const json::Value &obligation : *obligations)
        if (auto text = obligation.getAsString())
          out << "           remaining: " << *text << '\n';
    if (auto counterexample = entry->getString("counterexample");
        counterexample && !counterexample->empty())
      out << "           counterexample: " << *counterexample << '\n';
  }

  return failed ? 1 : 0;
}

int run(int argc, char **argv) { return run(argc, argv, RunOptions{}); }

} // namespace veryveri

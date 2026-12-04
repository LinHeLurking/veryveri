//===- main.cpp - veryveri-lean, the Lean 4 logic backend -----------------===//
//
// Invocation (the boundary the core uses, see docs/mlir-migration.md):
//
//     veryveri-lean <task.json> <module.mlir> <result.json>
//
// The backend reads the task, parses the same module, locates the observation
// point by its source location, translates the dependency slice to Lean 4,
// runs the pinned kernel, and writes a `veryveri.result` JSON.
//
// The result kind is derived from what happened, never from what was hoped:
//
//   proved      the kernel accepted the claim theorem with only the allowed
//               axioms and no diagnostic in the file
//   violated    the kernel accepted the concrete negated instance
//   unknown     a gap, an unfinished proof, or an unproved obligation remains
//   incomplete  the kernel or the search ran out of budget
//   tool_error  the backend could not do its job (never a program conclusion)
//
//===----------------------------------------------------------------------===//

#include "LeanTool.h"
#include "TaskIO.h"
#include "Translate.h"

#include "core/ir/VeryVeriDialect.h"
#include "core/verification/Result.h"
#include "core/verification/Task.h"

#include "llvm/ADT/SmallString.h"
#include "llvm/ADT/StringExtras.h"
#include "llvm/Support/CommandLine.h"
#include "llvm/Support/FileSystem.h"
#include "llvm/Support/InitLLVM.h"
#include "llvm/Support/JSON.h"
#include "llvm/Support/MemoryBuffer.h"
#include "llvm/Support/Path.h"
#include "llvm/Support/raw_ostream.h"

#include "mlir/Dialect/Arith/IR/Arith.h"
#include "mlir/Dialect/ControlFlow/IR/ControlFlowOps.h"
#include "mlir/Dialect/Func/IR/FuncOps.h"
#include "mlir/Dialect/SCF/IR/SCF.h"
#include "mlir/IR/MLIRContext.h"
#include "mlir/IR/Verifier.h"
#include "mlir/Parser/Parser.h"

#include <chrono>
#include <functional>
#include <optional>

using namespace llvm;
using namespace mlir;
using namespace veryveri;
using namespace veryveri::lean;
using namespace veryveri::verification;

namespace {

cl::OptionCategory leanCategory("veryveri-lean options");

cl::opt<std::string> taskPath(cl::Positional, cl::desc("<task.json>"),
                              cl::init(""), cl::cat(leanCategory));
cl::opt<std::string> modulePath(cl::Positional, cl::desc("<module.mlir>"),
                                cl::init(""), cl::cat(leanCategory));
cl::opt<std::string> resultPath(cl::Positional, cl::desc("<result.json>"),
                                cl::cat(leanCategory));
cl::opt<std::string> leanPath("lean", cl::desc("Path to the Lean executable"),
                              cl::init(""), cl::cat(leanCategory));
cl::opt<std::string> workDir("workdir",
                             cl::desc("Directory for proof artifacts and the "
                                      "kernel output; defaults to the "
                                      "directory of <result.json>"),
                             cl::init(""), cl::cat(leanCategory));
cl::opt<std::string> preludeOverride(
    "prelude", cl::desc("Path to Semantics.lean"), cl::init(""),
    cl::cat(leanCategory));
cl::opt<std::string> printFile("print-lean",
                               cl::desc("Print the generated Lean file"),
                               cl::init(""), cl::cat(leanCategory));
cl::opt<std::string> diagnoseLog(
    "diagnose-log",
    cl::desc("Diagnose a captured Lean log and print the acceptance decision "
             "as JSON (used by the gate tests)"),
    cl::init(""), cl::cat(leanCategory));

std::string describeConcrete(const LeanType &type, const ConcreteValue &value,
                             unsigned depth = 0) {
  switch (type.kind) {
  case TypeKind::Int:
  case TypeKind::MachineInt:
    return std::to_string(static_cast<long long>(value.i));
  case TypeKind::Bool:
    return value.b ? "true" : "false";
  case TypeKind::String:
    return "\"" + value.s + "\"";
  case TypeKind::Seq: {
    if (depth > 3)
      return "[...]";
    std::string text = "[";
    for (size_t index = 0; index < value.elements.size(); ++index) {
      if (index)
        text += ", ";
      text += describeConcrete(*type.fieldTypes[0], value.elements[index],
                               depth + 1);
    }
    text += "]";
    return text;
  }
  case TypeKind::Record: {
    if (depth > 3)
      return "{...}";
    std::string text = "{";
    for (size_t index = 0; index < type.fieldSource.size(); ++index) {
      if (index)
        text += ", ";
      text += type.fieldSource[index] + " = ";
      const ConcreteValue *field = nullptr;
      for (const auto &entry : value.fields)
        if (entry.first == type.fieldLean[index]) {
          field = &entry.second;
          break;
        }
      text += field ? describeConcrete(*type.fieldTypes[index], *field, depth + 1)
                    : "?";
    }
    text += "}";
    return text;
  }
  }
  return "?";
}

std::string safeName(StringRef text) {
  std::string result;
  for (char character : text)
    result.push_back(isAlnum(character) || character == '-' || character == '_'
                         ? character
                         : '_');
  return result;
}

std::string readFileOrEmpty(StringRef path) {
  auto buffer = MemoryBuffer::getFile(path);
  if (!buffer)
    return "";
  return (*buffer)->getBuffer().str();
}

/// Finds the line range of a declaration in the generated file.  Used to
/// attribute a diagnostic to the declaration it belongs to.
struct LineRange {
  uint32_t start = 0;
  uint32_t end = 0;
};

LineRange declarationRange(StringRef text, StringRef keyword,
                           StringRef name) {
  LineRange range;
  std::string needle = (keyword + " " + name).str();
  SmallVector<StringRef> lines;
  text.split(lines, '\n');
  for (size_t index = 0; index < lines.size(); ++index) {
    if (!range.start && lines[index].contains(needle)) {
      range.start = static_cast<uint32_t>(index + 1);
      continue;
    }
    if (range.start) {
      StringRef line = lines[index];
      bool startsDeclaration =
          line.starts_with("theorem ") || line.starts_with("def ") ||
          line.starts_with("structure ") || line.starts_with("-- obligation:");
      if (startsDeclaration) {
        range.end = static_cast<uint32_t>(index);
        return range;
      }
    }
  }
  if (range.start)
    range.end = static_cast<uint32_t>(lines.size());
  return range;
}

BackendResult baseResult(const Task &task, const LeanTool *tool) {
  BackendResult result;
  result.claimId = task.header.claimId;
  result.kind = ResultKind::ToolError;
  result.level = Level::None;
  result.checker.name = "veryveri-lean";
  result.checker.version = tool ? tool->version() : "unknown";
  return result;
}

void failWith(BackendResult &result, std::string message) {
  result.kind = ResultKind::ToolError;
  result.level = Level::None;
  result.errors.push_back(std::move(message));
}

/// Writes one artifact and records it in the result.
void addArtifact(BackendResult &result, StringRef role, StringRef path,
                 StringRef workDir) {
  Artifact artifact;
  artifact.role = role.str();
  artifact.path = path.str();
  SmallString<256> full(workDir);
  sys::path::append(full, path);
  if (auto digest = digestOfFile(full))
    artifact.digest = *digest;
  result.artifacts.push_back(std::move(artifact));
}

/// The core reports the location of every remaining obligation; keep the
/// helper in one place.
verification::Obligation makeObligation(StringRef what, const SourceLoc &where,
                                       StringRef reason) {
  verification::Obligation obligation;
  obligation.what = what.str();
  obligation.reason = reason.str();
  verification::SourceRange range;
  range.file = where.file;
  range.startLine = where.line;
  range.startColumn = where.column;
  range.endLine = where.line;
  range.endColumn = where.column;
  obligation.locations.push_back(std::move(range));
  return obligation;
}

std::string leanFileHeader(const Task &task, StringRef modulePath) {
  std::string header = "-- Generated by veryveri-lean\n";
  header += "-- claim: " + task.header.claimId + "\n";
  header += "-- module: " + modulePath.str() + "\n";
  header += "-- source digest: " + task.header.sourceDigest +
            "  module digest: " + task.header.moduleDigest + "\n";
  header += "-- This file is checked by the Lean 4 kernel; nothing in it is\n";
  header += "-- trusted unless the kernel accepts it.\n\n";
  return header;
}

std::string findPrelude() {
  if (!preludeOverride.empty())
    return preludeOverride;
  if (sys::fs::exists(VERYVERI_LEAN_SEMANTICS_PATH))
    return VERYVERI_LEAN_SEMANTICS_PATH;
  // Installed layout: <prefix>/bin/veryveri-lean + <prefix>/share/veryveri.
  SmallString<256> executable(sys::fs::getMainExecutable("veryveri-lean", nullptr));
  SmallString<256> candidate(
      sys::path::parent_path(sys::path::parent_path(executable)));
  sys::path::append(candidate, "share", "veryveri", "Semantics.lean");
  return candidate.str().str();
}

int diagnoseLogMode() {
  auto buffer = MemoryBuffer::getFile(diagnoseLog);
  if (!buffer) {
    errs() << "veryveri-lean: cannot read log '" << diagnoseLog << "'\n";
    return 2;
  }
  LeanRun run = parseLeanOutput((*buffer)->getBuffer());
  json::Object axioms;
  for (const auto &entry : run.axioms) {
    json::Array names;
    for (const std::string &axiom : entry.second.axioms)
      names.push_back(axiom);
    axioms[entry.first] = json::Object{
        {"reported", entry.second.reported},
        {"axioms", std::move(names)},
        {"allowed", axiomsAllowed(entry.second)},
    };
  }
  json::Array errors;
  for (const LeanMessage &message : run.messages)
    if (message.severity == "error")
      errors.push_back(message.text);
  json::Object decision{
      {"errors", std::move(errors)},
      {"axioms", std::move(axioms)},
      {"timed_out", run.timedOut},
  };
  json::OStream out(outs(), 2);
  out.value(json::Value(std::move(decision)));
  outs() << "\n";
  return 0;
}

/// Runs a generated file and returns the run, adding the file and log as
/// artifacts.
Expected<LeanRun> runGenerated(LeanTool &tool, StringRef directory,
                               StringRef fileName, StringRef text,
                               uint32_t timeoutMs, BackendResult &result) {
  SmallString<256> path(directory);
  sys::path::append(path, fileName);
  {
    std::error_code ec;
    raw_fd_ostream stream(path, ec);
    if (ec)
      return createStringError(ec, "cannot write " + path.str());
    stream << text;
    if (stream.has_error())
      return createStringError(inconvertibleErrorCode(),
                               "cannot write " + path.str());
  }
  addArtifact(result, "lean-proof", fileName, directory);

  Expected<LeanRun> run = tool.run(path, timeoutMs);
  if (!run)
    return run.takeError();
  addArtifact(result, "lean-log", fileName.str() + ".stdout", directory);
  return run;
}

} // namespace

int main(int argc, char **argv) {
  InitLLVM init(argc, argv);
  cl::ParseCommandLineOptions(argc, argv, "VeryVeri Lean 4 logic backend\n");

  if (!diagnoseLog.empty())
    return diagnoseLogMode();

  if (taskPath.empty() || modulePath.empty() || resultPath.empty()) {
    errs() << "veryveri-lean: expected <task.json> <module.mlir> <result.json>\n";
    return 2;
  }

  // The result file must always be written: the core distinguishes a written
  // tool_error from a crashed checker.
  BackendResult result;
  std::function<void()> postProcess;
  auto finish = [&](int code) {
    if (postProcess)
      postProcess();
    if (Error error = writeResult(resultPath, result)) {
      errs() << "veryveri-lean: " << toString(std::move(error)) << "\n";
      return 2;
    }
    return code;
  };

  Expected<Task> task = readTask(taskPath);
  if (!task) {
    result.claimId = "";
    failWith(result, toString(task.takeError()));
    return finish(0);
  }
  result = baseResult(*task, nullptr);

  // Artifacts live next to the result file unless the caller overrides the
  // directory; the core invokes the backend with only the three paths.
  if (workDir.empty()) {
    StringRef parent = sys::path::parent_path(resultPath);
    workDir = parent.empty() ? "." : parent.str();
  }
  if (std::error_code ec = sys::fs::create_directories(workDir)) {
    failWith(result, "cannot create the artifact directory '" +
                         std::string(workDir) + "': " + ec.message());
    return finish(0);
  }

  Expected<LeanTool> tool = LeanTool::create(leanPath, workDir);
  if (!tool) {
    failWith(result, toString(tool.takeError()));
    return finish(0);
  }
  result.checker.version = tool->version();

  MLIRContext context;
  context.allowUnregisteredDialects(false);
  context.loadDialect<arith::ArithDialect, cf::ControlFlowDialect,
                      func::FuncDialect, scf::SCFDialect,
                      vv::VeryVeriDialect>();
  OwningOpRef<ModuleOp> module =
      parseSourceFile<ModuleOp>(modulePath, &context);
  if (!module) {
    failWith(result, "cannot parse module '" + modulePath + "'");
    return finish(0);
  }
  if (failed(verify(*module))) {
    failWith(result, "module '" + modulePath + "' does not verify");
    return finish(0);
  }

  std::string moduleText = readFileOrEmpty(modulePath);
  Expected<ClaimModel> model = buildClaimModel(*module, *task, modulePath,
                                               moduleText);
  if (!model) {
    failWith(result, toString(model.takeError()));
    return finish(0);
  }
  model->claimId = task->header.claimId;
  result.scope = model->scope;
  result.trustedScopes = model->trustedScopes;

  std::string prelude = readFileOrEmpty(findPrelude());
  if (prelude.empty()) {
    failWith(result, "cannot read the Lean prelude (Semantics.lean)");
    return finish(0);
  }

  // `limits.timeoutMs` covers the whole task: every kernel invocation
  // (proof, conditional re-check, counterexample) shares one deadline.
  auto deadline = std::chrono::steady_clock::now() +
                  std::chrono::milliseconds(task->header.limits.timeoutMs);
  auto remainingMs = [&]() -> int64_t {
    std::chrono::milliseconds left =
        std::chrono::duration_cast<std::chrono::milliseconds>(
            deadline - std::chrono::steady_clock::now());
    return left.count() > 0 ? left.count() : 0;
  };
  auto runWithBudget = [&](llvm::StringRef fileName,
                           llvm::StringRef text) -> llvm::Expected<LeanRun> {
    int64_t left = remainingMs();
    if (left == 0) {
      LeanRun exhausted;
      exhausted.started = true;
      exhausted.timedOut = true;
      exhausted.output = "the task timeout was exhausted before the kernel ran";
      return exhausted;
    }
    return runGenerated(*tool, workDir, fileName, text,
                        static_cast<uint32_t>(left), result);
  };

  std::string baseName = safeName(task->header.claimId);
  if (baseName.empty())
    baseName = "claim";
  std::string proofName = "proof-" + baseName + ".lean";
  uint32_t timeoutMs = task->header.limits.timeoutMs;

  // ---- per-path verdicts -------------------------------------------------
  // A claim reached through several callee paths is also checked path by path:
  // each path is its own model (its branch edges are hypotheses) and its own
  // kernel run.  The claim-level result below is capped by the weakest path.
  std::vector<PathFinding> pathFindings;
  std::optional<ExplorationFacts> pathWitness;
  std::string pathWitnessDescription;

  auto checkPath = [&](ClaimModel &pm, unsigned number, PathFinding &finding) {
    if (pm.hasGaps()) {
      finding.verdict = "unknown";
      return;
    }
    std::string fileName = "path" + std::to_string(number) + "-" + baseName + ".lean";
    std::string fileText = leanFileHeader(*task, modulePath) + prelude + "\n" +
                           pm.renderProofFile(/*withObligationTheorems=*/true);
    Expected<LeanRun> pathRun = runWithBudget(fileName, fileText);
    if (!pathRun) {
      consumeError(pathRun.takeError());
      finding.verdict = "unknown";
      return;
    }
    if (pathRun->timedOut) {
      finding.verdict = "incomplete";
      return;
    }
    std::string pathClaim = pm.claimTheoremName();
    LineRange claimLines = declarationRange(fileText, "theorem", pathClaim);
    const AxiomReport *claimAx = pathRun->axiomsOf(pathClaim);
    bool claimOk = pathRun->errorsIn(claimLines.start, claimLines.end).empty() &&
                   claimAx && axiomsAllowed(*claimAx);
    std::string pathProved = pm.provedTheoremName();
    LineRange provedLines = declarationRange(fileText, "theorem", pathProved);
    const AxiomReport *provedAx = pathRun->axiomsOf(pathProved);
    bool provedOk = pathRun->errors().empty() && provedAx &&
                    axiomsAllowed(*provedAx) &&
                    pathRun->errorsIn(provedLines.start, provedLines.end).empty();
    if (provedOk && claimOk) {
      if (pm.rejection) {
        Counterexample reach = searchCounterexample(pm);
        if (!reach.pathReachable) {
          finding.verdict = reach.budgetExhausted ? "incomplete" : "unknown";
          return;
        }
      }
      finding.verdict = "proved";
      return;
    }
    Counterexample search = searchCounterexample(pm);
    if (search.found) {
      std::string witnessName = "vv_counterexample";
      std::string witnessText =
          leanFileHeader(*task, modulePath) + prelude + "\n" +
          pm.renderCounterexampleFile(search.args, witnessName);
      Expected<LeanRun> witnessRun = runWithBudget(
          "path" + std::to_string(number) + "-counterexample-" + baseName + ".lean",
          witnessText);
      if (!witnessRun) {
        consumeError(witnessRun.takeError());
        finding.verdict = "unknown";
        return;
      }
      if (witnessRun->timedOut) {
        finding.verdict = "incomplete";
        return;
      }
      const AxiomReport *witnessAx = witnessRun->axiomsOf(witnessName);
      LineRange witnessLines = declarationRange(witnessText, "theorem", witnessName);
      bool witnessOk = witnessRun->errors().empty() && witnessAx &&
                       axiomsAllowed(*witnessAx) &&
                       witnessRun->errorsIn(witnessLines.start, witnessLines.end).empty();
      if (witnessOk) {
        finding.verdict = "violated";
        if (!pathWitness) {
          ExplorationFacts facts;
          facts.exploredStates = search.exploredStates;
          facts.exploredDepth = 1;
          facts.stopReason = "counterexample found on one path";
          std::vector<std::string> witnessTrace;
          for (size_t index = 0; index < search.args.size(); ++index)
            witnessTrace.push_back(pm.params[index].name + " = " +
                                   describeConcrete(*pm.params[index].type,
                                                    search.args[index]));
          witnessTrace.push_back("on path: " + finding.description);
          witnessTrace.push_back("predicate false at " + pm.observation.str());
          facts.trace = std::move(witnessTrace);
          pathWitness = std::move(facts);
          pathWitnessDescription = finding.description;
        }
        return;
      }
    }
    finding.verdict = search.budgetExhausted ? "incomplete" : "unknown";
  };

  auto enumeratePaths = [&]() {
    std::vector<unsigned> script;
    unsigned number = 0;
    constexpr unsigned kMaxPaths = 16;
    while (true) {
      PathTrace trace;
      Expected<ClaimModel> pm = buildClaimModel(*module, *task, modulePath,
                                                moduleText, &script, &trace);
      if (!pm) {
        consumeError(pm.takeError());
        break;
      }
      // No multi-path callee: the claim has a single path and reports none.
      if (number == 0 && trace.choices.empty())
        break;
      if (number >= kMaxPaths) {
        PathFinding rest;
        rest.description = "further execution paths were not enumerated (path budget of " +
                           std::to_string(kMaxPaths) + " reached)";
        rest.verdict = "incomplete";
        pathFindings.push_back(std::move(rest));
        break;
      }
      pm->claimId = task->header.claimId;
      if (!trace.excluded) {
      PathFinding finding;
      finding.description = trace.description.empty()
                                ? "path " + std::to_string(number + 1)
                                : trace.description;
      finding.conditions = trace.conditions;
      finding.callees.push_back(pm->function);
      for (const std::string &callee : trace.callees)
        if (finding.callees.back() != callee)
          finding.callees.push_back(callee);
      checkPath(*pm, number + 1, finding);
      pathFindings.push_back(std::move(finding));
      ++number;
      }

      // Next script: depth first over the remaining alternatives.
      std::vector<unsigned> next = trace.choices;
      while (!next.empty() && next.back() + 1 >= trace.arity[next.size() - 1])
        next.pop_back();
      if (next.empty())
        break;
      ++next.back();
      script = std::move(next);
    }
  };

  postProcess = [&]() {
    if (result.kind != ResultKind::ToolError)
      enumeratePaths();
    if (pathFindings.empty() || result.kind == ResultKind::ToolError)
      return;
    if (pathFindings.size() > 1)
      result.paths = pathFindings;
    bool allProved = true;
    bool anyViolated = false;
    for (const PathFinding &finding : pathFindings) {
      if (finding.verdict != "proved")
        allProved = false;
      if (finding.verdict == "violated")
        anyViolated = true;
    }
    // The aggregate is never stronger than the weakest path.
    if (result.kind == ResultKind::Proved && !allProved) {
      result.kind = ResultKind::Unknown;
      result.level = Level::None;
      result.proof.reset();
      result.completion += "; downgraded: not every execution path is proved";
    }
    if (anyViolated && result.kind != ResultKind::Violated) {
      result.kind = ResultKind::Violated;
      result.level = Level::None;
      result.proof.reset();
      result.exploration = pathWitness;
      result.obligations.clear();
      result.obligations.push_back(makeObligation("a path to the observation is violated", model->observation, pathWitnessDescription));
      result.completion =
          "the Lean 4 kernel accepted a concrete witness on the path: " +
          pathWitnessDescription;
    }
  };

  std::vector<std::string> premises = model->condTexts;
  premises.insert(premises.end(), model->onRejectTexts.begin(),
                  model->onRejectTexts.end());
  // Name the route each call site took: a published summary or inlining.
  for (const std::string &theorem : model->usedTheorems)
    premises.push_back("used theorem " + theorem);
  for (const std::string &function : model->inlinedFunctions)
    premises.push_back("inlined @" + function);
  for (const Param &parameter : model->params)
    for (const std::string &bound : parameter.bounds)
      premises.push_back(bound);
  // Model-level assumptions (declared domain not translated, division
  // semantics, local `vv.assume` clauses) go to the protocol's explicit
  // `assumptions` field; `proof.premises` stays the theorem's hypotheses.
  result.assumptions = model->assumptions;
  for (const std::string &note : model->hintNotes)
    result.assumptions.push_back(note);

  // DESIGN §12 row 5: an explicit normal-return clause whose normal exit does
  // not exist is violated, but only when the kernel accepts that the false
  // guard condition cannot hold.  A budget limit or an unrefuted condition
  // never produces this conclusion.
  if (model->noNormalExit && !model->hasGaps()) {
    std::string noExitName = "no-exit-" + baseName + ".lean";
    std::string noExitText =
        leanFileHeader(*task, modulePath) + prelude + "\n" +
        model->renderNoExitFile();
    Expected<LeanRun> noExitRun = runWithBudget(noExitName, noExitText);
    if (!noExitRun) {
      failWith(result, toString(noExitRun.takeError()));
      return finish(0);
    }
    if (noExitRun->timedOut) {
      result.kind = ResultKind::Incomplete;
      result.level = Level::None;
      result.completion =
          "the kernel timed out checking that no normal exit exists";
      return finish(0);
    }
    const AxiomReport *noExitAxioms = noExitRun->axiomsOf("vv_no_normal_exit");
    LineRange noExitRange =
        declarationRange(noExitText, "theorem", "vv_no_normal_exit");
    bool noExitAccepted =
        noExitRun->errors().empty() && noExitAxioms &&
        axiomsAllowed(*noExitAxioms) &&
        noExitRun->errorsIn(noExitRange.start, noExitRange.end).empty();
    if (noExitAccepted) {
      result.kind = ResultKind::Violated;
      result.level = Level::None;
      result.completion = "no normal exit exists: " + model->noNormalExitReason +
                          "; the explicit normal-return clause can never hold";
      result.obligations.push_back(makeObligation(
          "no normal exit", model->noNormalExitLoc, model->noNormalExitReason));
      return finish(0);
    }
    result.kind = ResultKind::Unknown;
    result.level = Level::None;
    result.completion =
        "no normal exit was found, but the kernel did not accept that the "
        "guard condition is false: " + model->noNormalExitReason;
    result.obligations.push_back(makeObligation(
        "no normal exit not established", model->noNormalExitLoc,
        model->noNormalExitReason));
    return finish(0);
  }

  // A translation gap is a conclusion about what this run did not check.  The
  // definitions that could be translated are still archived for inspection.
  if (model->hasGaps()) {
    std::string text = leanFileHeader(*task, modulePath) + prelude + "\n" +
                       model->definitionsText();
    // Obligations established before the gap stay in the report too: a
    // symbolic range, for example, states its bound obligation and then
    // reports that the range itself is not modelled.
    for (const lean::Obligation &obligation : model->obligations)
      result.obligations.push_back(makeObligation(
          obligation.description, obligation.loc,
          "not discharged: the translation stopped before this obligation"));
    for (const Gap &gap : model->gaps) {
      result.coverageGaps.push_back(gap.describe());
      result.obligations.push_back(
          makeObligation("translation gap", gap.loc, gap.what));
    }
    result.kind = ResultKind::Unknown;
    result.level = Level::None;
    result.completion =
        "no theorem was generated: " +
        std::to_string(model->gaps.size()) +
        " operation(s) of the dependency slice are not modelled";
    if (!printFile.empty()) {
      std::error_code ec;
      raw_fd_ostream stream(printFile, ec);
      stream << text;
    }
    {
      SmallString<256> path(workDir);
      sys::path::append(path, proofName);
      std::error_code ec;
      raw_fd_ostream stream(path, ec);
      if (!ec)
        stream << text;
      addArtifact(result, "lean-translation", proofName, workDir);
    }
    return finish(0);
  }

  // Stage 1: definitions, obligations and the claim, checked in one run.
  std::string text = leanFileHeader(*task, modulePath) + prelude + "\n" +
                     model->renderProofFile(/*withObligationTheorems=*/true);
  if (!printFile.empty()) {
    std::error_code ec;
    raw_fd_ostream stream(printFile, ec);
    stream << text;
  }
  Expected<LeanRun> run = runWithBudget(proofName, text);
  if (!run) {
    failWith(result, toString(run.takeError()));
    return finish(0);
  }
  if (run->timedOut) {
    result.kind = ResultKind::Incomplete;
    result.level = Level::None;
    result.completion = "the Lean kernel exceeded the task timeout (" +
                        std::to_string(timeoutMs) + " ms)";
    result.obligations.push_back(makeObligation(
        "unfinished proof", model->observation, "kernel timeout"));
    return finish(0);
  }

  std::string claimTheorem = model->claimTheoremName();
  LineRange claimRange =
      declarationRange(text, "theorem", claimTheorem);
  std::vector<const LeanMessage *> claimErrors =
      run->errorsIn(claimRange.start, claimRange.end);
  const AxiomReport *claimAxioms = run->axiomsOf(claimTheorem);
  bool claimAccepted = claimErrors.empty() && claimAxioms &&
                       axiomsAllowed(*claimAxioms);

  // The composed theorem discharges every obligation; only its acceptance
  // (in a file with no diagnostic anywhere) may produce `proved`.
  std::string provedTheorem = model->provedTheoremName();
  LineRange provedRange = declarationRange(text, "theorem", provedTheorem);
  std::vector<const LeanMessage *> provedErrors =
      run->errorsIn(provedRange.start, provedRange.end);
  const AxiomReport *provedAxioms = run->axiomsOf(provedTheorem);
  bool provedAccepted = provedErrors.empty() && provedAxioms &&
                        axiomsAllowed(*provedAxioms);

  // Which obligations failed?
  std::vector<size_t> failedObligations;
  std::vector<const LeanMessage *> otherErrors;
  for (size_t index = 0; index < model->obligations.size(); ++index) {
    std::string obligationTheorem =
        model->obligations[index].name + "_holds";
    LineRange range = declarationRange(text, "theorem", obligationTheorem);
    bool failed = !run->errorsIn(range.start, range.end).empty();
    const AxiomReport *axioms = run->axiomsOf(obligationTheorem);
    if (!axioms || !axiomsAllowed(*axioms))
      failed = true;
    if (failed)
      failedObligations.push_back(index);
  }
  for (const LeanMessage *message : run->errors()) {
    bool inClaim = (message->line >= claimRange.start &&
                    message->line <= claimRange.end) ||
                   (message->line >= provedRange.start &&
                    message->line <= provedRange.end);
    bool inObligation = false;
    for (size_t index = 0; index < model->obligations.size(); ++index) {
      LineRange range = declarationRange(
          text, "theorem", model->obligations[index].name + "_holds");
      if (message->line >= range.start && message->line <= range.end)
        inObligation = true;
    }
    if (!inClaim && !inObligation)
      otherErrors.push_back(message);
  }

  if (!otherErrors.empty()) {
    result.kind = ResultKind::ToolError;
    result.level = Level::None;
    for (const LeanMessage *message : otherErrors)
      result.errors.push_back("lean: " + message->text);
    result.completion =
        "the generated Lean file did not compile; this is a backend failure, "
        "not a conclusion about the program";
    return finish(0);
  }

  // A normal-return observation reached where an `on_reject` require is false
  // means the callee returned normally although its own contract forbids it.
  // That is a violation, reported only with a witness the kernel accepts.
  for (size_t index : failedObligations) {
    const lean::Obligation &contract = model->obligations[index];
    if (!contract.onReject)
      continue;
    Counterexample witness =
        searchCounterexample(*model, 4096, static_cast<int>(index));
    if (!witness.found)
      continue;
    std::string witnessName = "vv_counterexample";
    std::string witnessText =
        leanFileHeader(*task, modulePath) + prelude + "\n" +
        model->renderCounterexampleFile(witness.args, witnessName,
                                        static_cast<int>(index));
    std::string witnessFile = "counterexample-" + baseName + ".lean";
    Expected<LeanRun> witnessRun = runWithBudget(witnessFile, witnessText);
    if (!witnessRun) {
      failWith(result, toString(witnessRun.takeError()));
      return finish(0);
    }
    if (witnessRun->timedOut) {
      result.kind = ResultKind::Incomplete;
      result.level = Level::None;
      result.completion = "the kernel timed out checking the on_reject witness";
      return finish(0);
    }
    const AxiomReport *witnessAxioms = witnessRun->axiomsOf(witnessName);
    LineRange witnessRange =
        declarationRange(witnessText, "theorem", witnessName);
    bool witnessAccepted =
        witnessRun->errors().empty() && witnessAxioms &&
        axiomsAllowed(*witnessAxioms) &&
        witnessRun->errorsIn(witnessRange.start, witnessRange.end).empty();
    if (!witnessAccepted)
      continue;
    result.kind = ResultKind::Violated;
    result.level = Level::None;
    result.completion =
        "the Lean 4 kernel accepted the concrete instance " + witnessName +
        ": it satisfies the path hypotheses and falsifies the `on_reject` "
        "require at " + contract.loc.str();
    ExplorationFacts facts;
    facts.exploredStates = witness.exploredStates;
    facts.exploredDepth = 1;
    facts.stopReason = "on_reject contract violated";
    std::vector<std::string> trace;
    for (size_t argument = 0; argument < witness.args.size(); ++argument)
      trace.push_back(model->params[argument].name + " = " +
                      describeConcrete(*model->params[argument].type,
                                       witness.args[argument]));
    trace.push_back("normal return reached at " + model->observation.str() +
                    " where the on_reject require at " + contract.loc.str() +
                    " is false");
    facts.trace = std::move(trace);
    result.exploration = std::move(facts);
    result.obligations.push_back(makeObligation(
        "normal return violates the on_reject require", contract.loc,
        "the callee returns normally on an input where its own contract "
        "forbids normal return: " + contract.description));
    return finish(0);
  }

  // A normal-return clause whose hypotheses include a guard condition is only
  // meaningful if some input satisfies them; otherwise the proof is vacuous.
  // A guard that refuses for every input is the §12 row 5 case above.
  if (!model->rejection && model->guardConditions && provedAccepted &&
      claimAccepted && failedObligations.empty()) {
    Counterexample reach = searchCounterexample(*model);
    if (!reach.pathReachable) {
      result.kind = reach.budgetExhausted ? ResultKind::Incomplete
                                          : ResultKind::Unknown;
      result.level = Level::None;
      result.completion =
          "the kernel accepted the clause under the guard condition, but no "
          "input in the searched domain satisfies it: the normal-return path "
          "is unreachable or its reachability is not shown";
      result.obligations.push_back(makeObligation(
          "the normal-return path is reachable", model->observation,
          "no concrete input satisfies the guard conditions of this clause"));
      return finish(0);
    }
  }

  if (model->rejection && provedAccepted && claimAccepted &&
      failedObligations.empty()) {
    // The kernel accepts any clause under unsatisfiable hypotheses, so a
    // rejection clause needs a witness input that reaches its path.
    Counterexample reach = searchCounterexample(*model);
    if (!reach.pathReachable) {
      result.kind = reach.budgetExhausted ? ResultKind::Incomplete
                                          : ResultKind::Unknown;
      result.level = Level::None;
      result.completion =
          "the kernel accepted the clause, but no input in the searched domain satisfies the path hypotheses: the rejection path is unreachable or its reachability is not shown, so the proof could be vacuous";
      result.obligations.push_back(makeObligation(
          "the rejection path is unreachable", model->observation,
          "no concrete input satisfies the path hypotheses of this rejection clause"));
      result.coverageGaps.push_back("the rejection path is unreachable at " +
                                    model->observation.str());
      return finish(0);
    }
  }

  // Inductive route over a fold: the claim, abstracted over the fold result, is
  // the candidate invariant (a check, not a synthesis).  Only the kernel's
  // acceptance of the whole file may give `proved`; a failed step theorem only
  // leaves the claim open and never produces `violated`.
  std::string inductionNote;
  if (!claimAccepted && model->inductionSite >= 0 && !model->rejection &&
      !model->guardConditions && !model->hasGaps()) {
    model->useInduction = true;
    const lean::FoldSite &site = model->foldSites[model->inductionSite];
    std::string inductionName = "induction-" + baseName + ".lean";
    std::string inductionText =
        leanFileHeader(*task, modulePath) + prelude + "\n" +
        model->renderProofFile(/*withObligationTheorems=*/true);
    Expected<LeanRun> inductionRun = runWithBudget(inductionName, inductionText);
    if (!inductionRun) {
      consumeError(inductionRun.takeError());
      inductionNote = "the inductive check could not run";
    } else if (inductionRun->timedOut) {
      inductionNote = "the kernel timed out on the inductive check";
    } else {
      const AxiomReport *indAxioms = inductionRun->axiomsOf(provedTheorem);
      if (inductionRun->errors().empty() && indAxioms &&
          axiomsAllowed(*indAxioms)) {
        result.kind = ResultKind::Proved;
        result.level = Level::Proved;
        result.completion =
            "the Lean 4 kernel accepted theorem " + provedTheorem +
            " by induction over the fold at " + site.loc.str();
        ProofFacts facts;
        facts.theorem = provedTheorem;
        facts.axioms = indAxioms->axioms;
        facts.premises = premises;
        facts.premises.push_back("inductive over " +
                                 (site.binder.empty() ? site.accName
                                                      : site.binder));
        result.proof = std::move(facts);
        result.scope += "; proved inductively over the fold at " +
                        site.loc.str() + "; proved on the full declared input domain";
        return finish(0);
      }
      for (const LeanMessage *message : inductionRun->errors()) {
        inductionNote = message->text.substr(0, 160);
        break;
      }
    }
    if (inductionNote.empty())
      inductionNote = "the step theorem was not accepted";
    model->useInduction = false;
  }

  if (provedAccepted && claimAccepted && failedObligations.empty()) {
    result.kind = ResultKind::Proved;
    result.level = Level::Proved;
    result.completion = "the Lean 4 kernel accepted theorem " + provedTheorem;
    ProofFacts facts;
    facts.theorem = provedTheorem;
    facts.axioms = provedAxioms->axioms;
    facts.premises = premises;
    result.proof = std::move(facts);
    result.scope += "; proved on the full declared input domain";
    return finish(0);
  }

  if (claimAccepted && !failedObligations.empty()) {
    // Conditional conclusion: the claim holds under the unproved definedness
    // obligations.  Report the sub-domain and the obligations with locations.
    // Archive a clean conditional proof: the same definitions and claim
    // theorem, without the obligation theorems that failed.
    std::string conditionalName = "conditional-" + baseName + ".lean";
    std::string conditionalText =
        leanFileHeader(*task, modulePath) + prelude + "\n" +
        model->renderProofFile(/*withObligationTheorems=*/false);
    Expected<LeanRun> conditionalRun =
        runWithBudget(conditionalName, conditionalText);
    bool conditionalClean =
        conditionalRun && !conditionalRun->timedOut &&
        conditionalRun->errors().empty() &&
        conditionalRun->axiomsOf(claimTheorem) &&
        axiomsAllowed(*conditionalRun->axiomsOf(claimTheorem));
    if (!conditionalRun) {
      consumeError(conditionalRun.takeError());
    }

    result.kind = ResultKind::Unknown;
    result.level = Level::None;
    result.completion =
        "the kernel accepted " + claimTheorem +
        " only under " + std::to_string(failedObligations.size()) +
        " unproved definedness obligation(s); the claim is proved on the "
        "sub-domain where those hold" +
        (conditionalClean
             ? "; the clean conditional artifact is " + conditionalName
             : "");
    ProofFacts facts;
    facts.theorem = claimTheorem;
    facts.axioms = claimAxioms->axioms;
    facts.premises = premises;
    for (size_t index : failedObligations) {
      const lean::Obligation &obligation = model->obligations[index];
      facts.premises.push_back("assumed: " + obligation.description);
      facts.uncovered.push_back(obligation.description + " at " +
                                obligation.loc.str());
    }
    result.proof = std::move(facts);

    Counterexample search = searchCounterexample(*model);
    for (size_t index : failedObligations) {
      const lean::Obligation &obligation = model->obligations[index];
      std::string reason =
          "not proved from the entry conditions and parameter types";
      if (search.hasDomainWitness &&
          search.domainWitnessLoc.likelySame(obligation.loc)) {
        reason += "; witness: ";
        for (size_t argument = 0; argument < search.domainWitnessArgs.size();
             ++argument) {
          const Param &parameter = model->params[argument];
          if (argument)
            reason += ", ";
          reason += parameter.name + " = " +
                    describeConcrete(*parameter.type,
                                     search.domainWitnessArgs[argument]);
        }
        reason += " — " + search.domainWitnessReason;
      }
      result.obligations.push_back(
          makeObligation(obligation.description, obligation.loc, reason));
      result.coverageGaps.push_back(obligation.description + " at " +
                                    obligation.loc.str());
    }
    return finish(0);
  }

  if (claimAccepted && failedObligations.empty()) {
    // The conditional claim and every obligation were accepted, but composing
    // them into the unconditional theorem failed.  That is still not a proof
    // of the claimed statement; report the remaining obligation.
    result.kind = ResultKind::Unknown;
    result.level = Level::None;
    result.completion =
        "the claim theorem was accepted under its obligations, but the "
        "unconditional composition " + provedTheorem + " was not accepted";
    std::string message;
    for (const LeanMessage *error : provedErrors)
      message += (message.empty() ? "" : "; ") + error->text;
    result.obligations.push_back(makeObligation(
        "unconditional conclusion", model->observation,
        message.empty() ? "kernel did not accept the composed theorem"
                        : message));
    return finish(0);
  }

  // Stage 2: the claim theorem itself was rejected.  Look for a concrete
  // counterexample and let the kernel check the concrete instance.
  Counterexample search = searchCounterexample(*model);
  if (search.found) {
    std::string counterexampleName = "vv_counterexample";
    std::string counterexampleText =
        leanFileHeader(*task, modulePath) + prelude + "\n" +
        model->renderCounterexampleFile(search.args, counterexampleName);
    std::string counterexampleFile = "counterexample-" + baseName + ".lean";
    Expected<LeanRun> counterexampleRun =
        runWithBudget(counterexampleFile, counterexampleText);
    if (!counterexampleRun) {
      failWith(result, toString(counterexampleRun.takeError()));
      return finish(0);
    }
    if (counterexampleRun->timedOut) {
      result.kind = ResultKind::Incomplete;
      result.level = Level::None;
      result.completion = "the kernel timed out checking the counterexample";
      return finish(0);
    }
    const AxiomReport *axioms = counterexampleRun->axiomsOf(counterexampleName);
    LineRange range =
        declarationRange(counterexampleText, "theorem", counterexampleName);
    bool accepted = counterexampleRun->errors().empty() && axioms &&
                    axiomsAllowed(*axioms) &&
                    counterexampleRun->errorsIn(range.start, range.end).empty();
    if (accepted) {
      result.kind = ResultKind::Violated;
      result.level = Level::None;
      result.completion =
          "the Lean 4 kernel accepted the concrete negated instance " +
          counterexampleName;
      ExplorationFacts facts;
      facts.exploredStates = search.exploredStates;
      facts.exploredDepth = 1;
      facts.stopReason = "counterexample found";
      std::vector<std::string> trace;
      for (size_t index = 0; index < search.args.size(); ++index) {
        const ConcreteValue &value = search.args[index];
        trace.push_back(model->params[index].name + " = " +
                        describeConcrete(*model->params[index].type, value));
      }
      trace.push_back("predicate false at " + model->observation.str());
      facts.trace = std::move(trace);
      result.exploration = std::move(facts);
      return finish(0);
    }
    result.obligations.push_back(makeObligation(
        "counterexample candidate rejected by the kernel", model->observation,
        "the concrete instance searched from the model was not accepted; the "
        "claim stays unresolved"));
  }

  result.kind = search.budgetExhausted ? ResultKind::Incomplete
                                       : ResultKind::Unknown;
  result.level = Level::None;
  result.completion = "the kernel did not accept the claim theorem and no "
                      "concrete counterexample was found";
  if (claimAxioms) {
    std::string axioms;
    for (const std::string &axiom : claimAxioms->axioms)
      axioms += (axioms.empty() ? "" : ", ") + axiom;
    result.completion += "; axioms of the rejected attempt: [" + axioms + "]";
  }
  std::string kernelMessage;
  for (const LeanMessage *message : claimErrors)
    kernelMessage += (kernelMessage.empty() ? "" : "; ") + message->text;
  result.obligations.push_back(makeObligation(
      "predicate at the observation point", model->observation,
      "the generated theorem could not be proved" +
          (kernelMessage.empty() ? "" : ": " + kernelMessage)));
  if (!inductionNote.empty() && model->inductionSite >= 0) {
    const lean::FoldSite &site = model->foldSites[model->inductionSite];
    std::string what = "the claim is not inductive for this fold";
    result.obligations.push_back(makeObligation(
        what, site.loc,
        "the claim, abstracted over the fold result, was not accepted as an "
        "invariant (" + inductionNote + ")"));
    result.coverageGaps.push_back(what + " at " + site.loc.str());
  }
  return finish(0);
}

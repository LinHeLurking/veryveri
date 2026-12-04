//===- main.cpp - veryveri-verify ----------------------------------------===//
//
// The verification driver.  It reads the shared IR for one verification unit,
// derives one task per observation point, asks a backend to check each task,
// and turns the backend results into evidence and a report.
//
// Nothing here decides on its own that a claim holds: the driver only selects
// what to check, records what came back, and applies the documented gate.
//
//===----------------------------------------------------------------------===//

#include "core/analysis/Guards.h"
#include "core/proofs/CallSites.h"
#include "core/proofs/DomainBounds.h"
#include "core/proofs/TheoremIndex.h"
#include "core/analysis/Preconditions.h"
#include "core/evidence/Evidence.h"
#include "core/ir/VeryVeriDialect.h"
#include "core/ir/VeryVeriOps.h"
#include "core/verification/Result.h"
#include "core/verification/Task.h"

#include "llvm/ADT/SmallString.h"
#include "llvm/ADT/StringExtras.h"
#include "llvm/ADT/StringRef.h"
#include "llvm/Support/CommandLine.h"
#include "llvm/Support/FileSystem.h"
#include "llvm/Support/JSON.h"
#include "llvm/Support/MemoryBuffer.h"
#include "llvm/Support/Path.h"
#include "llvm/Support/Process.h"
#include "llvm/Support/Program.h"
#include "llvm/Support/raw_ostream.h"

#include "mlir/Dialect/Arith/IR/Arith.h"
#include "mlir/Dialect/ControlFlow/IR/ControlFlowOps.h"
#include "mlir/Dialect/Func/IR/FuncOps.h"
#include "mlir/Dialect/SCF/IR/SCF.h"
#include "mlir/IR/BuiltinOps.h"
#include "mlir/IR/MLIRContext.h"
#include "mlir/IR/Verifier.h"
#include "mlir/Parser/Parser.h"

#include <map>
#include <string>
#include <vector>

using namespace llvm;
using namespace llvm::cl;
using namespace mlir;
using namespace mlir::func;
using namespace veryveri::vv;
using namespace veryveri;
using namespace veryveri::evidence;
using namespace veryveri::verification;

namespace {

cl::OptionCategory verifyCategory("veryveri-verify options");

cl::opt<std::string> inputModule(cl::Positional, cl::desc("<module.mlir>"),
                                 cl::Required, cl::cat(verifyCategory));
cl::opt<std::string> outputPath("out", cl::desc("Report directory"),
                                cl::init("."), cl::cat(verifyCategory));
cl::opt<std::string> backendCommand(
    "backend", cl::desc("Backend command for every task; receives <task.json> "
                        "<module.mlir> <output.json>"),
    cl::init(""), cl::cat(verifyCategory));
cl::opt<std::string> logicBackend(
    "logic-backend",
    cl::desc("Backend for logic tasks; defaults to --backend"),
    cl::init(""), cl::cat(verifyCategory));
cl::opt<std::string> temporalBackend(
    "temporal-backend",
    cl::desc("Backend for temporal tasks; defaults to --backend"),
    cl::init(""), cl::cat(verifyCategory));
cl::opt<int> defaultMaxDowngrade("max-downgrade",
                                 cl::desc("Default downgrade budget"),
                                 cl::init(1), cl::cat(verifyCategory));
cl::opt<std::string> defaultTarget("target", cl::desc("Default target level"),
                                   cl::init("bounded_proved"),
                                   cl::cat(verifyCategory));
cl::opt<int> timeoutMs("timeout",
                       cl::desc("Wall-clock budget per claim in ms; 0 means no "
                                "deadline, the default is 300000"),
                       cl::init(300000));

cl::opt<std::string> trustMode(
    "trust", cl::desc("allow|deny|strict: how trusted declarations are gated"),
    cl::init("allow"), cl::cat(verifyCategory));

/// One claim derived from the IR, together with the task handed to a backend.
struct Claim {
  std::string id;
  /// The clause operation this claim was derived from, when it has one.
  Operation *clause = nullptr;
  SourceRange origin;
  std::string function;
  Level target = Level::BoundedProved;
  int maxDowngrade = 1;
  std::string domain;
  Task task;
  std::string predicate;
};

/// A backend result plus the facts the gate needs.
struct ClaimOutcome {
  Claim claim;
  BackendResult result;
};

std::string digestOf(StringRef data) {
  // Content digests identify the module and sources in the report; a stable
  // FNV-1a hash is enough to detect drift inside one run and is recorded with
  // the algorithm name so a later release can adopt SHA-256 without ambiguity.
  uint64_t hash = 1469598103934665603ull;
  for (unsigned char byte : data.bytes()) {
    hash ^= byte;
    hash *= 1099511628211ull;
  }
  return "fnv1a64:" + utohexstr(hash);
}

SourceRange rangeOf(Location location) {
  SourceRange range;
  if (auto fileLoc = dyn_cast<FileLineColLoc>(location)) {
    range.file = fileLoc.getFilename().str();
    range.startLine = fileLoc.getLine();
    range.startColumn = fileLoc.getColumn();
    range.endLine = fileLoc.getLine();
    range.endColumn = fileLoc.getColumn();
  } else if (auto fused = dyn_cast<FusedLoc>(location)) {
    for (Location nested : fused.getLocations()) {
      SourceRange inner = rangeOf(nested);
      if (!inner.file.empty())
        return inner;
    }
  }
  return range;
}

std::string claimIdFor(FuncOp function, EnsureOp ensure, unsigned index) {
  if (auto explicitId = ensure->getAttrOfType<StringAttr>("claim"))
    return explicitId.getValue().str();
  // The identity is the function plus the clause's position in it; the source
  // location travels in the origin field, so moving a line does not rename the
  // claim and invalidate every reference to it.
  return function.getSymName().str() + "#ensure" + std::to_string(index);
}

Level levelAttr(Operation *op, StringRef name, Level fallback) {
  if (auto attr = op->getAttrOfType<StringAttr>(name))
    if (auto parsed = levelFromString(attr.getValue()))
      return *parsed;
  return fallback;
}

int intAttr(Operation *op, StringRef name, int fallback) {
  if (auto attr = op->getAttrOfType<IntegerAttr>(name))
    return static_cast<int>(attr.getInt());
  return fallback;
}

std::string stringAttr(Operation *op, StringRef name) {
  if (auto attr = op->getAttrOfType<StringAttr>(name))
    return attr.getValue().str();
  return {};
}

/// Derives one claim per `vv.ensure` in the module.  The execution prefix is
/// the set of `vv.require` conditions in the same block that precede it, which
/// is exactly the prefix the design attributes evidence to.
std::vector<Claim> deriveClaims(ModuleOp module, StringRef moduleDigest,
                                StringRef sourceDigest, const Level &target,
                                int maxDowngrade, StringRef domainDefault) {
  std::vector<Claim> claims;

  module.walk([&](FuncOp function) {
    // Declarations have no body to analyse; they still give `vv.call` its
    // symbol, which is why they stay in the module.
    if (function.isExternal())
      return;
    // Walk in program order so a clause observes the require conditions that
    // precede it, including when the clause sits inside a nested region such
    // as an `scf.if` the frontend kept.
    SmallVector<std::string> prefixConditions;
    SmallVector<std::string> prefixTexts;
    unsigned index = 0;
    function.walk([&](Operation *operation) {
      if (auto require = dyn_cast<RequireOp>(operation)) {
        SourceRange range = rangeOf(require.getLoc());
        prefixConditions.push_back("require@" +
                                   std::to_string(range.startLine));
        prefixTexts.push_back(stringAttr(require, "vv.reason"));
        return;
      }
      auto ensure = dyn_cast<EnsureOp>(operation);
      if (!ensure)
        return;
      ++index;

      Claim claim;
      claim.clause = ensure.getOperation();
      claim.id = claimIdFor(function, ensure, index);
      claim.origin = rangeOf(ensure.getLoc());
      claim.function = function.getSymName().str();
      claim.target = levelAttr(function, "vv.target", target);
      claim.maxDowngrade = intAttr(function, "vv.max_downgrade", maxDowngrade);
      claim.domain = stringAttr(function, "vv.domain");
      if (claim.domain.empty())
        claim.domain = domainDefault.str();

      Task task;
      task.header.claimId = claim.id;
      task.header.sourceDigest = sourceDigest.str();
      task.header.moduleDigest = moduleDigest.str();
      task.header.origin = claim.origin;
      task.header.domain = claim.domain;
      task.header.exit =
          exitFromString(ensure.getOn()).value_or(ExitKind::Return);
      // A clause is proved against the whole function it observes, not against
      // one expression: a property of a decision function inlines every branch
      // on its feasible paths.  The budget is per claim, and a claim that
      // exhausts it reports `incomplete` rather than a verdict, so a generous
      // default costs honesty nothing and stops a proof from being abandoned
      // for being large.  `vv.timeout_ms` overrides it per function.
      // A clause is proved against the whole function it observes, so a
      // decision function's property inlines every branch on its feasible
      // paths.  Slow is not wrong: the default is no deadline, and a cap is
      // something a caller asks for explicitly (--timeout or vv.timeout_ms).
      task.header.limits.timeoutMs = intAttr(function, "vv.timeout_ms", timeoutMs);
      task.kind = TaskKind::Logic;

      LogicPayload payload;
      payload.function = claim.function;
      // The backend parses the same module, so the reference is the printed
      // SSA name plus the observation's source location.
      // The backend locates the clause in this module by the observation
      // point; source text travels alongside it for the report only.
      payload.predicate = "ensure@" + std::to_string(claim.origin.startLine) +
                          ":" + std::to_string(claim.origin.startColumn);
      payload.predicateText = stringAttr(ensure, "vv.predicate");
      payload.entryConditions.assign(prefixConditions.begin(),
                                     prefixConditions.end());
      payload.entryConditionTexts.assign(prefixTexts.begin(), prefixTexts.end());
      if (auto result = ensure.getResult())
        payload.observations.push_back("result");
      task.logic = std::move(payload);

      if (auto deps = function->getAttrOfType<ArrayAttr>("vv.dependencies"))
        for (Attribute dependency : deps)
          if (auto text = dyn_cast<StringAttr>(dependency))
            task.header.dependencies.push_back(text.getValue().str());

      claim.predicate = task.logic->predicateText.empty()
                            ? task.logic->predicate
                            : task.logic->predicateText;
      claim.task = std::move(task);
      claims.push_back(std::move(claim));
    });
  });

  // A model contributes one claim per invariant and per temporal goal.  The
  // task names the model and its declared operations; the backend reads the
  // module for their bodies, so the atomicity premise and the operation set
  // stay attached to what was actually declared.
  module.walk([&](ModelOp model) {
    std::vector<std::string> operations;
    std::vector<std::string> environment;
    for (Operation &entry : model.getBody().front().without_terminator()) {
      if (auto operation = dyn_cast<OperationOp>(entry))
        operations.push_back(operation.getCallee().str());
      else if (auto action = dyn_cast<EnvActionOp>(entry))
        environment.push_back(action.getSymName().str());
    }

    auto addTemporal = [&](std::string id, StringRef property,
                           SourceRange origin, std::string scope) {
      Claim claim;
      claim.id = model.getSymName().str() + "#" + id;
      claim.origin = origin;
      claim.function = model.getSymName().str();
      claim.target = levelAttr(model, "vv.target", target);
      claim.maxDowngrade = intAttr(model, "vv.max_downgrade", maxDowngrade);
      claim.domain = scope;
      claim.predicate = property.str();

      Task task;
      task.header.claimId = claim.id;
      task.header.sourceDigest = sourceDigest.str();
      task.header.moduleDigest = moduleDigest.str();
      task.header.origin = claim.origin;
      task.header.domain = claim.domain;
      task.header.exit = ExitKind::Exit;
      task.header.limits.timeoutMs = intAttr(model, "vv.timeout_ms", timeoutMs);
      task.header.limits.maxStates = intAttr(model, "vv.max_states", 100000);
      task.header.limits.maxDepth = intAttr(model, "vv.max_depth", 100);
      task.kind = TaskKind::Temporal;

      TemporalPayload payload;
      // A model that declares the range it is about decides what the checker
      // should explore; without one the task keeps its default envelope.
      if (auto bounds = model->getAttrOfType<DictionaryAttr>("bounds")) {
        bool known = false;
        int64_t lower = 0, upper = 0;
        for (NamedAttribute entry : bounds.getValue()) {
          auto range = dyn_cast<DenseI64ArrayAttr>(entry.getValue());
          if (!range || range.size() != 2)
            continue;
          lower = known ? std::min(lower, range[0]) : range[0];
          upper = known ? std::max(upper, range[1]) : range[1];
          known = true;
        }
        if (known) {
          payload.lowerBound = lower;
          payload.upperBound = upper;
        }
      }
      payload.model = model.getSymName().str();
      payload.initial = "init@" + std::to_string(
                                     rangeOf(model.getLoc()).startLine);
      payload.operations = operations;
      payload.environmentActions = environment;
      payload.property = property.str();
      task.temporal = std::move(payload);

      claim.task = std::move(task);
      claims.push_back(std::move(claim));
    };

    unsigned invariantIndex = 0;
    for (Operation &entry : model.getBody().front().without_terminator()) {
      if (auto invariant = dyn_cast<InvariantOp>(entry)) {
        ++invariantIndex;
        std::string scope = "reachable states of " +
                            model.getSymName().str() + " through " +
                            std::to_string(operations.size()) +
                            " declared operation(s)";
        addTemporal("invariant" + std::to_string(invariantIndex) + "-" +
                        invariant.getName().str(),
                    invariant.getName(), rangeOf(invariant.getLoc()), scope);
      } else if (auto temporal = dyn_cast<TemporalOp>(entry)) {
        addTemporal("temporal-" + temporal.getName().str() + "-" +
                        temporal.getKind().str(),
                    temporal.getName(), rangeOf(temporal.getLoc()),
                    "temporal goal over " + model.getSymName().str());
      }
    }
  });

  return claims;
}

/// Builds the result for a clause that sits inside an explicit trusted scope.
///
/// The declaration is what the developer promised; the core does not check the
/// implementation against it, so the evidence is the premise itself, with its
/// contract, location and audit state, and the trust policy decides whether a
/// consumer may rely on it.
static std::optional<BackendResult> declaredTrust(Operation *clause) {
  if (!clause)
    return std::nullopt;
  TrustScopeOp scope;
  for (Operation *parent = clause->getParentOp(); parent;
       parent = parent->getParentOp())
    if (auto candidate = dyn_cast<TrustScopeOp>(parent))
      scope = candidate;

  if (!scope)
    return std::nullopt;

  BackendResult result;
  result.kind = ResultKind::Declared;
  result.level = Level::UnsafeProved;
  result.checker = {"developer-declaration", "1"};
  result.completion = "not checked: the scope is a declared premise";
  TrustedScope entry;
  if (auto file = dyn_cast<FileLineColLoc>(scope.getLoc())) {
    entry.location = file.getFilename().str() + ":" +
                     std::to_string(file.getLine()) + ":" +
                     std::to_string(file.getColumn());
  }
  entry.contract = scope.getContract().str();
  entry.reason = scope.getReason().str();
  entry.auditStatus = scope.getAuditStatus().str();
  if (auto digest = scope.getAuditDigest())
    entry.digest = digest->str();
  result.trustedScopes.push_back(std::move(entry));
  return result;
}

/// Reports a contradiction in the claim's own entry clauses.
///
/// A contract that cannot be satisfied says nothing about the implementation.
/// The design makes that a violation rather than an empty input domain, and
/// names the clauses that exclude each other.
static std::optional<BackendResult> checkPreconditions(ModuleOp module,
                                                       const Claim &claim) {
  auto function = module.lookupSymbol<FuncOp>(claim.function);
  if (!function || function.isExternal())
    return std::nullopt;

  analysis::PreconditionResult preconditions =
      analysis::analyzePreconditions(function);
  if (!preconditions.unsatisfiable && preconditions.contradictions.empty())
    return std::nullopt;

  BackendResult result;
  result.claimId = claim.id;
  result.kind = ResultKind::Violated;
  result.level = Level::None;
  result.checker = {"precondition-analysis", "1"};
  result.completion = "the entry contract cannot be satisfied";
  result.scope = claim.domain;
  for (const analysis::Contradiction &contradiction :
       preconditions.contradictions) {
    Obligation obligation;
    obligation.what = "entry clauses: " + contradiction.first + " and " +
                      contradiction.second;
    obligation.reason = contradiction.reason;
    if (contradiction.firstLine)
      obligation.locations.push_back(
          {claim.origin.file, contradiction.firstLine, 0,
           contradiction.firstLine, 0});
    result.obligations.push_back(std::move(obligation));
  }
  return result;
}

/// Builds `runtime_checked` evidence for one clause from the guards the source
/// actually executes.
///
/// The level is claimed for a clause only when that clause's own guard is
/// confirmed, every entry clause is confirmed, and the function has no
/// unmodelled construct on any path.  Anything else becomes the claim's
/// remaining obligation.
static BackendResult analyzeRuntimeGuards(ModuleOp module, const Claim &claim) {
  BackendResult result;
  result.claimId = claim.id;
  result.kind = ResultKind::Unknown;
  result.level = Level::None;
  result.checker = {"guard-analysis", "1"};

  auto function = module.lookupSymbol<FuncOp>(claim.function);
  if (!function || function.isExternal()) {
    result.errors.push_back("the analysed function is not in the module");
    return result;
  }

  analysis::GuardResult guards = analysis::analyzeGuards(function);
  result.completion = guards.confirmed ? "complete" : "guards not confirmed";

  for (const std::string &gap : guards.gaps)
    result.coverageGaps.push_back("path not analysed: " + gap);
  for (const std::string &obligation : guards.domainObligations)
    result.assumptions.push_back(obligation);

  bool ownConfirmed = false;
  bool entryConfirmed = true;
  for (const analysis::GuardFinding &finding : guards.findings) {
    bool isOwnClause =
        finding.kind == "exit" &&
        finding.location.startLine == claim.origin.startLine &&
        finding.location.startColumn == claim.origin.startColumn;
    if (isOwnClause)
      ownConfirmed = finding.verdict == analysis::GuardVerdict::Confirmed;
    if (finding.kind == "entry" &&
        finding.verdict != analysis::GuardVerdict::Confirmed)
      entryConfirmed = false;

    if (finding.verdict == analysis::GuardVerdict::Confirmed)
      continue;
    Obligation obligation;
    obligation.what = (finding.kind == "entry" ? "entry clause: "
                                               : "exit clause: ") +
                      (finding.clause.empty() ? finding.reason
                                              : finding.clause);
    obligation.reason =
        std::string(analysis::toString(finding.verdict)) + " — " +
        finding.reason;
    if (!finding.location.file.empty())
      obligation.locations.push_back(finding.location);
    result.obligations.push_back(std::move(obligation));
  }

  if (ownConfirmed && entryConfirmed && guards.gaps.empty()) {
    result.kind = ResultKind::RuntimeChecked;
    result.level = Level::RuntimeChecked;
    result.scope = claim.domain.empty()
                       ? "supported paths of " + claim.function
                       : claim.domain;
    result.completion =
        "guards confirmed on every supported path; failures refuse the value";
    return result;
  }

  if (result.obligations.empty() &&
      result.errors.empty()) {
    result.obligations.push_back(
        Obligation{"clause guard", {}, "no guard protects this clause"});
  }
  return result;
}

/// Runs one backend process.  A missing or failing checker is a tool error:
/// it says nothing about the program and must never be reported as `unknown`.
/// Selects the checker for a task.  A logic obligation and a finite-state
/// model need different tools, and the choice belongs to the core: a backend
/// that receives a task it cannot read would have to guess what it means.
static std::string backendFor(const Claim &claim) {
  const std::string &specific =
      claim.task.kind == TaskKind::Temporal ? temporalBackend : logicBackend;
  if (!specific.empty())
    return specific;
  return backendCommand;
}

BackendResult runBackend(const Claim &claim, StringRef modulePath,
                         StringRef workDir) {
  BackendResult result;
  result.claimId = claim.id;
  result.kind = ResultKind::ToolError;
  result.level = Level::None;

  const std::string command = backendFor(claim);
  if (command.empty()) {
    result.errors.push_back(
        "no backend was configured for this task kind; pass --backend or the "
        "kind-specific option");
    return result;
  }

  // Claim ids contain source characters; keep artifact names portable.
  std::string safeId;
  for (char character : claim.id)
    safeId.push_back(llvm::isAlnum(character) || character == '-' ||
                             character == '_'
                         ? character
                         : '_');

  SmallString<128> taskPath(workDir);
  sys::path::append(taskPath, "task-" + safeId + ".json");
  SmallString<128> resultPath(workDir);
  sys::path::append(resultPath, "result-" + safeId + ".json");

  {
    std::error_code ec;
    raw_fd_ostream taskFile(taskPath, ec);
    if (ec) {
      result.errors.push_back("cannot write task file: " + ec.message());
      return result;
    }
    taskFile << toJSON(claim.task);
    if (taskFile.has_error()) {
      result.errors.push_back("cannot write task file");
      return result;
    }
  }

  // The backend is an ordinary process: command, task path, module path,
  // result path.  Keeping the boundary at files means any checker can be
  // swapped in without the core knowing its language.
  SmallVector<StringRef> arguments;
  arguments.push_back(command);
  arguments.push_back(taskPath);
  arguments.push_back(modulePath);
  arguments.push_back(resultPath);

  std::string errorMessage;
  int exitCode = sys::ExecuteAndWait(command, arguments, std::nullopt,
                                     {}, 60, 0, &errorMessage);
  if (exitCode != 0) {
    result.errors.push_back("backend exited with " + std::to_string(exitCode) +
                            (errorMessage.empty() ? "" : ": " + errorMessage));
    return result;
  }

  auto buffer = MemoryBuffer::getFile(resultPath);
  if (!buffer) {
    result.errors.push_back("backend produced no result file");
    return result;
  }
  auto parsed = json::parse((*buffer)->getBuffer());
  if (!parsed) {
    result.errors.push_back("backend result is not valid JSON");
    return result;
  }
  auto decoded = resultFromJSON(*parsed);
  if (!decoded) {
    result.errors.push_back("backend result does not follow the protocol");
    return result;
  }
  return *decoded;
}

Evidence toEvidence(const Claim &claim, const BackendResult &result,
                    const GateOutcome &gateOutcome) {
  Evidence evidence;
  evidence.claimId = claim.id;
  evidence.judgment = claim.predicate;
  evidence.origin = claim.origin;
  evidence.target = claim.target;
  evidence.ownLevel = result.level;
  evidence.effectiveLevel = gateOutcome.effective;
  evidence.policyResult = gateOutcome.result;
  evidence.scope = result.scope.empty() ? claim.domain : result.scope;
  evidence.completion = result.completion;
  evidence.dependencies = claim.task.header.dependencies;
  evidence.coverageGaps = result.coverageGaps;
  for (const TrustedScope &scope : result.trustedScopes) {
    evidence.trustedScopes.push_back({scope.digest, scope.auditStatus});
    std::string path = scope.location.empty() ? "(unspecified location)"
                                              : scope.location;
    if (!scope.contract.empty())
      path += " — " + scope.contract;
    path += " (audit: " +
            (scope.auditStatus.empty() ? "unknown" : scope.auditStatus) + ")";
    evidence.riskPaths.push_back(path);
  }
  // Premises travel with the conclusion: a bounded model result states the
  // atomicity it depends on, a proof states the hypotheses the kernel kept.
  evidence.assumptions = result.assumptions;
  if (result.proof)
    for (const std::string &premise : result.proof->premises)
      evidence.assumptions.push_back(premise);
  for (const Obligation &obligation : result.obligations) {
    evidence.obligations.push_back(obligation.what + ": " + obligation.reason);
    if (!obligation.locations.empty()) {
      const SourceRange &range = obligation.locations.front();
      evidence.obligations.back() += " (" + sys::path::filename(range.file).str() +
                                     ":" + std::to_string(range.startLine) + ")";
    }
  }
  if (result.exploration) {
    evidence.bounds = "states=" + std::to_string(result.exploration->exploredStates) +
                      " depth=" + std::to_string(result.exploration->exploredDepth);
  }
  if (result.kind == ResultKind::Violated) {
    std::string trace;
    if (result.exploration)
      for (StringRef step : result.exploration->trace)
        trace += (trace.empty() ? "" : " -> ") + step.str();
    evidence.counterexample = trace;
  }
  evidence.checker = result.checker.name + " " + result.checker.version;
  for (const std::string &error : result.errors)
    evidence.obligations.push_back("checker: " + error);
  for (const std::string &reason : gateOutcome.reasons)
    evidence.assumptions.push_back(reason);
  return evidence;
}

json::Value reportToJSON(const std::vector<ClaimOutcome> &outcomes,
                         const std::vector<Evidence> &evidence,
                         StringRef moduleDigest,
                         const proofs::TheoremIndex &theorems,
                         const std::vector<std::vector<proofs::CallSiteFact>>
                             &callSiteFacts) {
  json::Array claims;
  size_t failed = 0;
  for (size_t index = 0; index < outcomes.size(); ++index) {
    const Evidence &entry = evidence[index];
    bool passed = entry.policyResult == PolicyResult::Satisfied ||
                  entry.policyResult == PolicyResult::AcceptedWithDowngrade ||
                  entry.policyResult == PolicyResult::Unsafe;
    if (!passed)
      ++failed;

    json::Array obligations;
    for (const std::string &obligation : entry.obligations)
      obligations.push_back(obligation);
    json::Array gaps;
    for (const std::string &gap : entry.coverageGaps)
      gaps.push_back(gap);

    claims.push_back(json::Object{
        {"claim_id", entry.claimId},
        {"judgment", entry.judgment},
        {"file", entry.origin.file},
        {"line", entry.origin.startLine},
        {"column", entry.origin.startColumn},
        {"target_level", toString(entry.target)},
        // A trusted declaration carries no machine-checked level: it is a
        // premise, so the report shows the policy result and the risk path
        // instead of pretending the claim has a strength.
        {"own_level", entry.policyResult == PolicyResult::Unsafe
                          ? json::Value(nullptr)
                          : json::Value(toString(entry.ownLevel))},
        {"effective_level", entry.policyResult == PolicyResult::Unsafe
                                ? json::Value(nullptr)
                                : json::Value(toString(entry.effectiveLevel))},
        {"policy_result", toString(entry.policyResult)},
        {"scope", entry.scope},
        {"completion", entry.completion},
        {"checker", entry.checker},
        {"counterexample", entry.counterexample},
        {"obligations", std::move(obligations)},
        {"coverage_gaps", std::move(gaps)},
        {"trusted_scopes", [&] {
           json::Array array;
           for (const TrustedScope &scope : outcomes[index].result.trustedScopes)
             array.push_back(json::Object{{"location", scope.location},
                                          {"contract", scope.contract},
                                          {"audit_status", scope.auditStatus},
                                          {"digest", scope.digest},
                                          {"reason", scope.reason}});
           return array;
         }()},
        {"risk_paths", [&] {
           json::Array array;
           for (const std::string &path : entry.riskPaths)
             array.push_back(path);
           return array;
         }()},
        // One verdict per execution path behind the claim, so a property that
        // goes through branches or callees is read path by path.
        {"paths", [&] {
           auto strings = [](const std::vector<std::string> &items) {
             json::Array values;
             for (const std::string &item : items)
               values.push_back(item);
             return values;
           };
           json::Array array;
           for (const PathFinding &path : outcomes[index].result.paths)
             array.push_back(json::Object{{"description", path.description},
                                          {"verdict", path.verdict},
                                          {"conditions", strings(path.conditions)},
                                          {"callees", strings(path.callees)}});
           return array;
         }()},
        // What each call in this claim's function needs from the path that
        // reaches it, with the callee's clauses substituted by the actual
        // arguments.
        {"call_sites", [&] {
           auto strings = [](const std::vector<std::string> &items) {
             json::Array values;
             for (const std::string &item : items)
               values.push_back(item);
             return values;
           };
           json::Array array;
           for (const proofs::CallSiteFact &site :
                callSiteFacts[index])
             array.push_back(json::Object{
                 {"callee", site.callee},
                 {"line", static_cast<int64_t>(site.line)},
                 {"column", static_cast<int64_t>(site.column)},
                 {"premises", strings(site.premises)},
                 {"guarantees", strings(site.guarantees)},
                 {"established", site.established},
                 {"reason", site.reason},
             });
           return array;
         }()},
        {"assumptions", [&] {
           json::Array array;
           for (const std::string &item : entry.assumptions)
             array.push_back(item);
           return array;
         }()},
        {"dependencies", [&] {
           json::Array array;
           for (const std::string &item : entry.dependencies)
             array.push_back(item);
           return array;
         }()},
    });
  }

  return json::Object{
      {"schema", "veryveri.report"},
      {"version", 1},
      {"module_digest", moduleDigest.str()},
      {"claims", std::move(claims)},
      // Published facts: what a checker accepted or refuted, keyed by the
      // function and the judgment.  A consumer can see which conclusions exist
      // before it relies on one.
      {"theorems", [&] {
         json::Array list;
         for (const proofs::Theorem &theorem : theorems.all())
           list.push_back(json::Object{
               {"claim_id", theorem.claimId},
               {"function", theorem.function},
               {"judgment", theorem.judgment},
               {"domain", theorem.domain},
               {"level", theorem.level},
               {"status", theorem.accepted ? "accepted" : "refuted"},
               {"file", theorem.location.file},
               {"line", static_cast<int64_t>(theorem.location.startLine)},
           });
         return list;
       }()},
      {"summary",
       json::Object{{"claims", outcomes.size()},
                    {"failed", failed},
                    {"passed", outcomes.size() - failed}}},
  };
}

int run() {
  MLIRContext context;
  context.allowUnregisteredDialects(false);
  context.loadDialect<arith::ArithDialect, cf::ControlFlowDialect,
                      func::FuncDialect, scf::SCFDialect, vv::VeryVeriDialect>();

  auto module = parseSourceFile<ModuleOp>(inputModule, &context);
  if (!module) {
    errs() << "veryveri-verify: cannot parse " << inputModule << "\n";
    return 2;
  }
  if (failed(verify(*module))) {
    errs() << "veryveri-verify: " << inputModule << " does not verify\n";
    return 2;
  }

  std::string moduleText;
  {
    raw_string_ostream stream(moduleText);
    module->print(stream);
  }
  std::string moduleDigest = digestOf(moduleText);

  std::string sourceText;
  {
    auto buffer = MemoryBuffer::getFile(inputModule);
    if (buffer)
      sourceText = (*buffer)->getBuffer().str();
  }
  std::string sourceDigest = digestOf(sourceText);

  Level target = levelFromString(defaultTarget).value_or(Level::BoundedProved);
  TrustPolicy trust = TrustPolicy::Allow;
  if (trustMode == "deny")
    trust = TrustPolicy::Deny;
  else if (trustMode == "strict")
    trust = TrustPolicy::Strict;
  int maxDowngrade = defaultMaxDowngrade;

  // The report directory holds task and result files while backends run, so it
  // has to exist before the first task is handed out.
  if (std::error_code dirEc = sys::fs::create_directories(outputPath)) {
    errs() << "veryveri-verify: cannot create " << outputPath << ": "
           << dirEc.message() << "\n";
    return 2;
  }

  std::vector<Claim> claims =
      deriveClaims(*module, moduleDigest, sourceDigest, target, maxDowngrade,
                   /*domainDefault=*/"");

  // First pass: what did each claim establish on its own?
  std::vector<ClaimOutcome> outcomes;
  // By value: the task is amended with hints as earlier claims are accepted.
  for (Claim claim : claims) {
    // A contradictory contract is a violation of the specification, whatever
    // backend would have been asked to check it.
    // A summary published earlier in this run is offered to this claim, so a
    // caller that comes after its callee is decided from the proved summary
    // instead of re-deriving it.  Only accepted results are offered.
    for (const ClaimOutcome &earlier : outcomes) {
      if (earlier.result.kind != ResultKind::Proved &&
          earlier.result.kind != ResultKind::BoundedProved &&
          earlier.result.kind != ResultKind::RuntimeChecked)
        continue;
      bool called = false;
      for (const std::string &dependency : claim.task.header.dependencies)
        if (dependency == earlier.claim.function)
          called = true;
      if (!called)
        continue;
      TheoremHint hint;
      hint.claimId = earlier.claim.id;
      hint.function = earlier.claim.function;
      hint.postcondition = earlier.claim.predicate;
      claim.task.logic->theorems.push_back(std::move(hint));
    }

    std::optional<BackendResult> declaration = declaredTrust(claim.clause);
    std::optional<BackendResult> contradiction =
        checkPreconditions(*module, claim);
    BackendResult result =
        declaration     ? *declaration
        : contradiction ? *contradiction
                        : (claim.target == Level::RuntimeChecked ||
                   // With no checker configured, source guards are the only
                   // evidence there is — but only when they confirm something.
                   // A function with no confirmed guard leaves the task with
                   // the configuration error: "no checker was asked" is a
                   // defect in the run, not an inconclusive verdict.
                   (backendFor(claim).empty() &&
                    analyzeRuntimeGuards(*module, claim).kind ==
                        ResultKind::RuntimeChecked)
               // `runtime_checked` is evidence from the source itself, not
               // from a solver.
               ? analyzeRuntimeGuards(*module, claim)
               : runBackend(claim, inputModule, outputPath));
    outcomes.push_back({claim, std::move(result)});
  }

  // Retry: a claim left open because a function it calls was not proved may be
  // decided once that function's summary is published.  Only accepted results
  // become summaries, and only a claim that actually calls the function is
  // offered one.
  {
    struct Summary {
      std::string claimId;
      std::string function;
      std::string precondition;
      std::string postcondition;
    };
    std::map<std::string, Summary> summaries;
    for (const ClaimOutcome &outcome : outcomes) {
      if (outcome.result.kind != ResultKind::Proved &&
          outcome.result.kind != ResultKind::BoundedProved &&
          outcome.result.kind != ResultKind::RuntimeChecked)
        continue;
      Summary summary;
      summary.claimId = outcome.claim.id;
      summary.function = outcome.claim.function;
      summary.postcondition = outcome.claim.predicate;
      auto function = module->lookupSymbol<FuncOp>(outcome.claim.function);
      if (function && !function.isExternal())
        for (Operation &operation : function.getBody().front())
          if (auto require = dyn_cast<RequireOp>(&operation)) {
            if (require->getAttrOfType<StringAttr>("vv.kind"))
              continue;
            if (!summary.precondition.empty())
              summary.precondition += " and ";
            if (auto reason = require->getAttrOfType<StringAttr>("vv.reason"))
              summary.precondition += reason.getValue().str();
            else
              summary.precondition += "an entry clause";
          }
      summaries[outcome.claim.id] = std::move(summary);
    }

    if (!summaries.empty())
      for (ClaimOutcome &outcome : outcomes) {
        if (outcome.result.kind != ResultKind::Unknown)
          continue;
        if (backendFor(outcome.claim).empty() ||
            outcome.claim.target == Level::RuntimeChecked)
          continue;
        bool hinted = false;
        for (const std::string &dependency :
             outcome.claim.task.header.dependencies)
          for (const auto &[id, summary] : summaries) {
            if (summary.function != dependency)
              continue;
            TheoremHint hint;
            hint.claimId = id;
            hint.function = summary.function;
            hint.precondition = summary.precondition;
            hint.postcondition = summary.postcondition;
            outcome.claim.task.logic->theorems.push_back(std::move(hint));
            hinted = true;
          }
        if (!hinted)
          continue;
        BackendResult retried =
            runBackend(outcome.claim, inputModule, outputPath);
        if (retried.kind != ResultKind::Unknown)
          outcome.result = std::move(retried);
      }
  }

  // Second pass: resolve the dependencies each claim actually used, so a
  // downgrade accumulates along the chain instead of being forgiven at every
  // edge.  A dependency named by function collects that function's claims; the
  // weakest of them is what the caller inherited.
  llvm::StringMap<Level> effectiveByClaim;
  for (const ClaimOutcome &outcome : outcomes)
    effectiveByClaim[outcome.claim.id] = outcome.result.level;

  // A bounded conclusion covers the range it states.  When both sides declare
  // one, the caller may inherit only inside it: an amount proof for 0..100 is
  // not evidence for 101, and a caller that says nothing about the value has
  // not established anything about it.
  llvm::StringMap<proofs::BoundMap> declaredBounds;
  llvm::StringMap<proofs::BoundMap> coveredBounds;
  for (const ClaimOutcome &outcome : outcomes) {
    declaredBounds[outcome.claim.id] =
        proofs::parseBounds(outcome.claim.domain);
    if (!outcome.result.bounds.empty()) {
      proofs::BoundMap declared;
      for (const ValueBound &bound : outcome.result.bounds) {
        proofs::Bounds range;
        range.lower = bound.lower;
        range.upper = bound.upper;
        declared[bound.variable] = range;
      }
      coveredBounds[outcome.claim.id] = std::move(declared);
    } else {
      // A checker that states no structured range leaves only the prose; the
      // prose is read conservatively, and a shape it cannot parse states no
      // bound rather than a generous one.
      coveredBounds[outcome.claim.id] =
          proofs::parseBounds(outcome.result.scope);
    }
  }

  auto inheritable = [&](const ClaimOutcome &caller,
                         const ClaimOutcome &dependency) -> bool {
    // Only a finite range bounds a model exploration.  A one-sided scope like
    // "x >= 0" is an assumption about the input, not a limit of what was
    // explored, so it does not restrict inheritance.
    proofs::BoundMap finite;
    for (const auto &[name, bounds] : coveredBounds[dependency.claim.id])
      if (bounds.lower && bounds.upper)
        finite[name] = bounds;
    if (finite.empty())
      return true;
    return proofs::covers(finite, declaredBounds[caller.claim.id]);
  };

  std::set<std::string> notInherited;
  auto resolve = [&](const Claim &claim, const ClaimOutcome &caller) {
    SmallVector<Level> levels;
    for (const std::string &dependency : claim.task.header.dependencies) {
      // A dependency may name a claim (`f#ensure1`) or a function (`f`).
      SmallVector<StringRef> ids;
      if (dependency.find('#') != std::string::npos) {
        ids.push_back(dependency);
      } else {
        for (const ClaimOutcome &outcome : outcomes)
          if (StringRef(outcome.claim.id).starts_with(dependency + "#"))
            ids.push_back(outcome.claim.id);
      }
      for (StringRef id : ids) {
        auto found = effectiveByClaim.find(id);
        if (found == effectiveByClaim.end())
          continue;
        auto outcome = llvm::find_if(outcomes, [&](const ClaimOutcome &entry) {
          return entry.claim.id == id;
        });
        if (outcome == outcomes.end())
          continue;
        if (!inheritable(caller, *outcome)) {
          // Outside the range the dependency proved: the caller cannot stand on
          // it.  Record the reason and contribute no strength.
          notInherited.insert(claim.id);
          levels.push_back(Level::None);
          continue;
        }
        levels.push_back(found->second);
      }
    }
    return levels;
  };

  // Relax until stable: a chain of any length ends at the weakest link.
  for (size_t round = 0; round < outcomes.size(); ++round) {
    bool changed = false;
    for (const ClaimOutcome &outcome : outcomes) {
      if (outcome.result.level == Level::UnsafeProved ||
          outcome.result.level == Level::UnsafeBoundedProved)
        continue;
      Level level = outcome.result.level;
      for (Level dependency : resolve(outcome.claim, outcome))
        if (verification::strengthRank(dependency) <
            verification::strengthRank(level))
          level = dependency;
      Level &current = effectiveByClaim[outcome.claim.id];
      if (current != level) {
        current = level;
        changed = true;
      }
    }
    if (!changed)
      break;
  }

  // Call-site facts are computed once, next to the module they describe.
  std::vector<std::vector<proofs::CallSiteFact>> callSiteFacts;
  callSiteFacts.reserve(outcomes.size());
  for (const ClaimOutcome &outcome : outcomes) {
    auto function = module->lookupSymbol<FuncOp>(outcome.claim.function);
    if (!function || function.isExternal()) {
      callSiteFacts.emplace_back();
      continue;
    }
    callSiteFacts.push_back(proofs::analyzeCallSites(function));
  }

  std::vector<Evidence> evidence;
  for (const ClaimOutcome &outcome : outcomes) {
    const Claim &claim = outcome.claim;
    const BackendResult &result = outcome.result;

    GateInput input;
    input.target = claim.target;
    input.own = result.level;
    input.maxDowngrade = claim.maxDowngrade;
    input.trust = trust;
    input.counterexample = result.kind == ResultKind::Violated;
    input.unresolved = result.kind == ResultKind::Unknown ||
                       result.kind == ResultKind::Incomplete;
    input.toolError = result.kind == ResultKind::ToolError;

    // The audit state is whatever the backend found; the driver does not
    // upgrade a declaration to approved on its way to the gate.
    for (const TrustedScope &scope : result.trustedScopes)
      input.trustedScopes.push_back({scope.digest, scope.auditStatus});

    // Dependencies contribute their own effective level, except trusted ones:
    // those are premises the trust policy gates, not strengths to compare.
    for (Level level : resolve(claim, outcome))
      if (level != Level::UnsafeProved && level != Level::UnsafeBoundedProved)
        input.dependencies.push_back(level);

    // A dependency that is itself a declaration is inherited as a premise.
    for (const std::string &dependency : claim.task.header.dependencies) {
      for (const ClaimOutcome &other : outcomes) {
        if (other.claim.id != dependency)
          continue;
        for (const TrustedScope &scope : other.result.trustedScopes)
          input.trustedScopes.push_back({scope.digest, scope.auditStatus});
      }
    }

    GateOutcome gateOutcome = evidence::gate(input);
    Evidence entry = toEvidence(claim, result, gateOutcome);
    if (notInherited.count(claim.id))
      entry.assumptions.push_back(
          "a dependency was proved only for the range it states (" +
          proofs::describeBounds(coveredBounds[claim.id]) +
          "), which this claim's domain (" +
          (claim.domain.empty() ? "unstated" : claim.domain) +
          ") does not establish");
    evidence.push_back(std::move(entry));
  }

  // Published facts: only what a checker accepted or refuted, keyed by the
  // function and judgment it is about.  Two facts that cannot both hold stop
  // the run instead of appearing as two lines in a report.
  proofs::TheoremIndex theorems;
  for (const ClaimOutcome &outcome : outcomes) {
    const BackendResult &result = outcome.result;
    proofs::Theorem theorem;
    theorem.claimId = outcome.claim.id;
    theorem.function = outcome.claim.function;
    theorem.judgment = outcome.claim.predicate;
    theorem.domain = outcome.claim.domain;
    theorem.level = toString(result.level).str();
    theorem.location = outcome.claim.origin;
    theorem.accepted =
        result.kind == ResultKind::Proved ||
        result.kind == ResultKind::BoundedProved ||
        result.kind == ResultKind::RuntimeChecked ||
        result.kind == ResultKind::Declared;
    theorem.refuted = result.kind == ResultKind::Violated;
    theorems.publish(std::move(theorem));
  }
  std::vector<proofs::Conflict> conflicts = theorems.conflicts();
  for (const proofs::Conflict &conflict : conflicts)
    errs() << "veryveri-verify: " << conflict.reason << " ("
           << conflict.first.claimId << " and " << conflict.second.claimId
           << ")\n";

  SmallString<128> reportPath(outputPath);
  sys::path::append(reportPath, "report.json");
  {
    std::error_code ec;
    raw_fd_ostream report(reportPath, ec);
    if (ec) {
      errs() << "veryveri-verify: cannot write report: " << ec.message() << "\n";
      return 2;
    }
    report << reportToJSON(outcomes, evidence, moduleDigest, theorems,
                           callSiteFacts);
  }

  // A contradictory published pair is a defect in the run itself, not a claim
  // that failed: report it as such and stop before the per-claim summary can
  // be read as a verdict.
  if (!conflicts.empty())
    return 2;

  unsigned failed = 0;
  for (const Evidence &entry : evidence) {
    bool passed = entry.policyResult == PolicyResult::Satisfied ||
                  entry.policyResult == PolicyResult::AcceptedWithDowngrade ||
                  entry.policyResult == PolicyResult::Unsafe;
    if (!passed)
      ++failed;
    errs() << (passed ? "PASS " : "FAIL ") << entry.claimId << "  "
           << toString(entry.policyResult) << "  target="
           << toString(entry.target) << " effective="
           << toString(entry.effectiveLevel);
    if (!entry.obligations.empty())
      errs() << "  " << entry.obligations.front();
    errs() << "\n";
  }

  return failed == 0 ? 0 : 1;
}

} // namespace

int main(int argc, char **argv) {
  cl::ParseCommandLineOptions(argc, argv,
                              "VeryVeri verification driver\n");
  return run();
}

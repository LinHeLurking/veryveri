//===- Backend.cpp - the TLC backend's check(task) -----------------------===//

#include "Backend.h"

#include "Model.h"
#include "Tla.h"
#include "Tlc.h"

#include "llvm/ADT/StringExtras.h"
#include "llvm/ADT/StringRef.h"
#include "llvm/Support/FileSystem.h"
#include "llvm/Support/JSON.h"
#include "llvm/Support/Path.h"
#include "llvm/Support/raw_ostream.h"

#include <algorithm>

using namespace llvm;
using namespace veryveri::verification;

namespace veryveri::tlc {
namespace {

std::string digestOf(StringRef data) {
  // Same stable content digest the core's driver uses for module and source
  // digests; it detects drift inside one run and is recorded with its
  // algorithm name.
  uint64_t hash = 1469598103934665603ull;
  for (unsigned char byte : data.bytes()) {
    hash ^= byte;
    hash *= 1099511628211ull;
  }
  return "fnv1a64:" + utohexstr(hash);
}

std::string stringField(const json::Object &object, StringRef name) {
  if (auto value = object.getString(name))
    return value->str();
  return {};
}

uint64_t numberField(const json::Object &object, StringRef name,
                     uint64_t fallback) {
  if (auto value = object.getInteger(name))
    return *value;
  return fallback;
}

std::string parameterize(ArrayRef<std::string> values) {
  std::string text;
  for (auto [index, value] : llvm::enumerate(values)) {
    if (index)
      text += index + 1 == values.size() ? " and " : ", ";
    text += value;
  }
  return text;
}

std::vector<std::string> implementationOperations(const ModelSpec &model) {
  std::vector<std::string> operations;
  for (const OperationDecl &decl : model.operations)
    if (decl.kind != "environment")
      operations.push_back(decl.name);
  return operations;
}

std::vector<std::string> environmentSteps(const ModelSpec &model) {
  std::vector<std::string> steps;
  for (const OperationDecl &decl : model.operations)
    if (decl.kind == "environment")
      steps.push_back(decl.name);
  return steps;
}

std::string describeRanges(const TlaOptions &options);

std::string scopeOf(const ModelSpec &model, const TlaOptions &options) {
  std::vector<std::string> operations = implementationOperations(model);
  std::vector<std::string> environment = environmentSteps(model);

  std::string scope = "model @" + model.symbol + " with state (";
  for (auto [index, field] : llvm::enumerate(model.state)) {
    if (index)
      scope += ", ";
    scope += field.name;
  }
  scope += "); declared operations (one atomic step each): " +
           (operations.empty() ? std::string("none")
                               : parameterize(operations)) +
           "; ";
  if (!environment.empty() || !model.envActions.empty()) {
    for (const EnvActionDecl &decl : model.envActions)
      environment.push_back(decl.name);
    scope += "environment steps (not weakly fair, not covered by the atomicity "
             "premise): " + parameterize(environment) + "; ";
  }
  std::vector<std::string> invariants;
  for (const InvariantDecl &invariant : model.invariants)
    invariants.push_back(invariant.name);
  std::vector<std::string> temporal;
  for (const TemporalDecl &goal : model.temporal)
    temporal.push_back(goal.name);
  scope += "declared invariants: ";
  scope += invariants.empty() ? "none" : parameterize(invariants);
  scope += "; declared temporal goals: ";
  scope += temporal.empty() ? "none" : parameterize(temporal);
  scope += "; finite domain: " + describeRanges(options) + "; ";
  scope += "fairness: weak fairness WF_vars(step) for every declared operation "
           "step, the runtime's fixed scheduling semantics for all projects and "
           "models (not configurable); ";
  scope += "ATOMICITY PREMISE: " +
           (operations.empty()
                ? std::string("the model declares no implementation operation, "
                              "so there is nothing for the atomicity premise to "
                              "cover")
                : atomicityPremise(operations)) +
           ".";
  return scope;
}

std::vector<std::string> assumptionsOf(const ModelSpec &model,
                                       const TlaOptions &options,
                                       const TemporalTask &task) {
  std::vector<std::string> operations = implementationOperations(model);
  std::vector<std::string> environment = environmentSteps(model);

  std::vector<std::string> assumptions;
  if (!operations.empty())
    assumptions.push_back("atomicity premise: " + atomicityPremise(operations));
  if (!environment.empty())
    assumptions.push_back(
        "environment steps (" + parameterize(environment) +
        ") are part of Next but are not weakly fair: the implementation does "
        "not perform them, so progress cannot rely on them being scheduled");
  assumptions.push_back(
      "scheduling: weak fairness WF_vars(step) for every declared operation "
      "step is the runtime's fixed semantics, identical for all projects and "
      "models, and is not a per-task or per-model option");
  assumptions.push_back(
      "finite domain: " + describeRanges(options) +
      "; a step whose successor leaves a value's range is not taken, so the "
      "exploration covers the declared finite domain only");
  assumptions.push_back(
      "initial state: the checked initial state is the one the model's vv.init "
      "declares in the module" +
      (task.initial.empty()
           ? std::string(" (the task carries no separate initial reference)")
           : "; the task's initial reference \"" + task.initial +
                 "\" is informational in this version and is not compared "
                 "against it"));
  for (const EnvActionDecl &decl : model.envActions)
    assumptions.push_back(
        "environment action \"" + decl.name + "\" (\"" + decl.effect +
        "\") has no transition body in the IR, so its effect on the model state "
        "cannot be derived; it is modelled as a stuttering step and the result "
        "holds only for environment behaviour that does not change the declared "
        "state");
  return assumptions;
}

/// What the exploration was restricted to, one value at a time.  The result
/// also states this as structured data; the prose stays for the reader.
std::string describeRanges(const TlaOptions &options) {
  std::vector<std::string> bounded;
  bool anyInteger = false;
  for (const FieldRange &range : options.ranges) {
    if (!range.integer)
      continue;
    anyInteger = true;
    bounded.push_back(range.variable + " in [" + std::to_string(range.lower) +
                      ", " + std::to_string(range.upper) + "]");
  }
  if (!anyInteger)
    return "the model has no integer state value, so no numeric range was "
           "imposed (its values are finite by type)";
  return parameterize(bounded) +
         " (the intersection of the model's declared domain and the task's "
         "iteration bounds)";
}

SourceRange rangeOf(const Gap &gap) {
  SourceRange range;
  range.file = gap.file;
  range.startLine = gap.line;
  range.startColumn = gap.column;
  range.endLine = gap.line;
  range.endColumn = gap.column;
  return range;
}

/// Renders one counterexample state with the fields in declared order and the
/// step mapped back to the declared operation name.
std::string renderState(const TlcTraceState &state, uint64_t index,
                        const ModelSpec &model, const TlaModule &tla,
                        const TlcTraceState *previous) {
  // A step names the declared operation and the place it was declared, so the
  // counterexample maps back to source (§7.4, §9).
  const OperationDecl *declaration = nullptr;
  std::string step = state.action;
  if (step == "Initial predicate" || StringRef(state.label).starts_with("<Initial"))
    step = "<initial>";
  else if (step == "Stuttering")
    step = "<stuttering: no declared operation changes the state>";
  else if (auto it = tla.actionNames.find(step); it != tla.actionNames.end()) {
    step = it->second;
    for (const OperationDecl &decl : model.operations)
      if (decl.name == it->second)
        declaration = &decl;
  }
  else if (step.empty())
    step = state.label;

  std::string text = "state " + std::to_string(index) + ": " + step;
  if (declaration && !declaration->file.empty())
    text += " (declared at " + declaration->file + ":" +
            std::to_string(declaration->line) + ")";
  text += "  {";
  for (auto [position, field] : llvm::enumerate(model.state)) {
    if (position)
      text += ", ";
    text += field.name + " = ";
    const std::string *value = nullptr;
    for (const auto &entry : state.values)
      if (entry.first == tlaIdentifier(field.name))
        value = &entry.second;
    // A stuttering step repeats the previous state, and TLC prints no variable
    // values for it; carry them forward so the trace reads as one behavior.
    if (!value && previous)
      for (const auto &entry : previous->values)
        if (entry.first == tlaIdentifier(field.name))
          value = &entry.second;
    text += value ? *value : "?";
  }
  text += "}";
  return text;
}

} // namespace

std::optional<TemporalTask> parseTemporalTask(StringRef text,
                                              std::string &error) {
  Expected<json::Value> parsed = json::parse(text);
  if (!parsed) {
    error = "the task is not valid JSON";
    return std::nullopt;
  }
  const json::Object *object = parsed->getAsObject();
  if (!object) {
    error = "the task is not a JSON object";
    return std::nullopt;
  }
  if (stringField(*object, "schema") != "veryveri.task") {
    error = "the task does not carry the veryveri.task schema";
    return std::nullopt;
  }
  TemporalTask task;
  task.claimId = stringField(*object, "claim_id");
  if (stringField(*object, "kind") != "temporal") {
    error = "the TLC backend checks temporal tasks, this task is \"" +
            stringField(*object, "kind") + "\"";
    return std::nullopt;
  }
  const json::Object *temporal = object->getObject("temporal");
  if (!temporal) {
    error = "the temporal task has no temporal payload";
    return std::nullopt;
  }
  task.modelName = stringField(*temporal, "model");
  task.initial = stringField(*temporal, "initial");
  task.property = stringField(*temporal, "property");
  if (task.modelName.empty()) {
    error = "the temporal payload does not name a model";
    return std::nullopt;
  }
  if (auto *operations = temporal->getArray("operations"))
    for (const json::Value &value : *operations)
      if (auto operation = value.getAsString())
        task.operations.push_back(operation->str());
  if (auto *actions = temporal->getArray("environment_actions"))
    for (const json::Value &value : *actions)
      if (auto action = value.getAsString())
        task.environmentActions.push_back(action->str());
  if (const json::Object *bounds = temporal->getObject("bounds")) {
    if (auto lower = bounds->getInteger("lower"))
      task.lowerBound = *lower;
    if (auto upper = bounds->getInteger("upper"))
      task.upperBound = *upper;
  }
  if (const json::Object *limits = object->getObject("limits")) {
    task.timeoutMs =
        static_cast<uint32_t>(numberField(*limits, "timeout_ms", 15000));
    task.maxStates =
        static_cast<uint32_t>(numberField(*limits, "max_states", 100000));
    task.maxDepth =
        static_cast<uint32_t>(numberField(*limits, "max_depth", 100));
  }
  if (task.timeoutMs == 0)
    task.timeoutMs = 15000;
  task.valid = true;
  return task;
}

BackendResult check(const TemporalTask &task, mlir::ModuleOp module,
                    const Options &options,
                    std::optional<std::vector<ValueBound>> *exploredBounds) {
  BackendResult result;
  result.claimId = task.claimId;
  result.kind = ResultKind::ToolError;
  result.level = Level::None;
  result.checker.name = "VeryVeri TLC backend";
  result.checker.version = "tla2tools.jar (TLC 2.19)";

  std::string error;
  std::optional<ModelSpec> extracted =
      extractModel(module, task.modelName, error);
  if (!extracted) {
    result.kind = ResultKind::Unknown;
    result.scope = "model @" + task.modelName +
                   " could not be read from the module";
    result.completion = "no check was run";
    Obligation obligation;
    obligation.what = "the model declared by the task is not in the module";
    obligation.reason = error;
    result.obligations.push_back(std::move(obligation));
    return result;
  }
  ModelSpec &model = *extracted;

  // The explored range of every value: the model's declared domain intersected
  // with the task's iteration bounds.  Both the module and the result state this
  // one range, so a caller can be refused outside it without reading prose.
  TlaOptions tlaOptions;
  std::vector<ValueBound> bounded;
  for (const StateField &field : model.state) {
    FieldRange range;
    range.variable = field.name;
    if (!isIntegerField(field)) {
      range.integer = false;
      tlaOptions.ranges.push_back(std::move(range));
      continue;
    }
    range.lower = task.lowerBound;
    range.upper = task.upperBound;
    for (const DeclaredRange &declared : model.declaredRanges) {
      if (declared.field != field.name)
        continue;
      range.lower = std::max(range.lower, declared.lower);
      range.upper = std::min(range.upper, declared.upper);
    }
    if (range.lower > range.upper) {
      Gap gap;
      gap.where = "model @" + model.symbol;
      gap.what = "the declared domain of \"" + field.name +
                 "\" does not meet the task's iteration bounds [" +
                 std::to_string(task.lowerBound) + ", " +
                 std::to_string(task.upperBound) + "], so there is no finite "
                 "range to explore";
      gap.file = model.file;
      gap.line = model.line;
      gap.column = model.column;
      model.gaps.push_back(std::move(gap));
      continue;
    }
    ValueBound bound;
    bound.variable = field.name;
    bound.lower = range.lower;
    bound.upper = range.upper;
    bounded.push_back(std::move(bound));
    tlaOptions.ranges.push_back(std::move(range));
  }

  std::vector<std::string> declaredOperators;
  for (const OperationDecl &decl : model.operations)
    declaredOperators.push_back(decl.name);

  // The task's operation list is the scheduling set.  It must be exactly the
  // set the model declares, otherwise the checked model is not the declared
  // one.
  if (!task.operations.empty()) {
    // The core names a declared operation either by its model symbol or by the
    // source function it binds; both identify the same declaration.
    auto known = [&](const std::string &name) {
      for (const OperationDecl &decl : model.operations)
        if (decl.name == name || decl.callee == name)
          return true;
      return false;
    };
    bool matched = task.operations.size() == model.operations.size();
    for (const std::string &name : task.operations)
      matched = matched && known(name);
    if (!matched) {
      Gap gap;
      gap.where = "model @" + model.symbol;
      gap.what = "the task schedules operations (" +
                 parameterize(task.operations) +
                 ") that are not exactly the declared operations (" +
                 parameterize(declaredOperators) + ")";
      model.gaps.push_back(std::move(gap));
    }
  }

  // An unmodelled construct never becomes a silent approximation: the check is
  // not run and the gap is handed back with its source location.
  if (!model.gaps.empty()) {
    result.kind = ResultKind::Unknown;
    result.scope = scopeOf(model, tlaOptions);
    result.completion =
        "the model was not checked: " + std::to_string(model.gaps.size()) +
        " gap(s) between the task, the declared operations and the modelled "
        "subset; the first is: " + model.gaps.front().describe();
    for (const Gap &gap : model.gaps) {
      result.coverageGaps.push_back(gap.describe());
      Obligation obligation;
      obligation.what = gap.where + ": " + gap.what;
      obligation.reason =
          "the transition this construct belongs to is not modelled, so no "
          "bounded claim is made";
      if (!gap.file.empty())
        obligation.locations.push_back(rangeOf(gap));
      result.obligations.push_back(std::move(obligation));
    }
    result.assumptions = assumptionsOf(model, tlaOptions, task);
    return result;
  }

  TlaModule tla = emitTla(model, tlaOptions, task.property);
  if (!tla.ok) {
    result.kind = ResultKind::Unknown;
    result.scope = "model @" + model.symbol;
    result.completion = "no check was run: " + tla.error;
    Obligation obligation;
    obligation.what = "the requested property could not be checked";
    obligation.reason = tla.error;
    result.obligations.push_back(std::move(obligation));
    return result;
  }

  result.scope = scopeOf(model, tlaOptions);
  result.assumptions = assumptionsOf(model, tlaOptions, task);

  // Artifacts first: the result refers to the exact module the checker read.
  std::string safeClaim = task.claimId.empty() ? "task" : task.claimId;
  for (char &character : safeClaim)
    if (!isAlnum(character) && character != '-' && character != '_')
      character = '_';
  SmallString<256> workDirectory(options.artifactDirectory);
  sys::path::append(workDirectory, "tlc-" + safeClaim);
  if (std::error_code ec = sys::fs::create_directories(workDirectory)) {
    result.kind = ResultKind::ToolError;
    result.errors.push_back("cannot create the artifact directory " +
                            workDirectory.str().str() + ": " + ec.message());
    return result;
  }

  std::string moduleFile = tla.moduleName + ".tla";
  std::string configFile = tla.moduleName + ".cfg";
  {
    SmallString<256> path(workDirectory);
    sys::path::append(path, moduleFile);
    std::error_code ec;
    raw_fd_ostream file(path, ec);
    if (ec) {
      result.kind = ResultKind::ToolError;
      result.errors.push_back("cannot write the TLA+ module: " + ec.message());
      return result;
    }
    file << tla.text;
  }
  {
    SmallString<256> path(workDirectory);
    sys::path::append(path, configFile);
    std::error_code ec;
    raw_fd_ostream file(path, ec);
    if (ec) {
      result.kind = ResultKind::ToolError;
      result.errors.push_back("cannot write the TLC configuration: " +
                              ec.message());
      return result;
    }
    file << tla.config;
  }

  auto artifact = [&](StringRef role, StringRef name,
                      StringRef contents) -> Artifact {
    Artifact entry;
    entry.role = role.str();
    entry.path = (Twine("tlc-") + safeClaim + "/" + name).str();
    entry.digest = digestOf(contents);
    return entry;
  };
  result.artifacts.push_back(artifact("tla-model", moduleFile, tla.text));
  result.artifacts.push_back(artifact("tlc-config", configFile, tla.config));

  if (options.jar.empty()) {
    result.kind = ResultKind::ToolError;
    result.errors.push_back(
        "no tla2tools.jar was configured; pass --tla-tools <jar> or set "
        "VERYVERI_TLA2TOOLS");
    return result;
  }

  TlcInvocation invocation;
  invocation.java = options.java;
  invocation.jar = options.jar;
  invocation.workDirectory = workDirectory.str().str();
  invocation.moduleName = tla.moduleName;
  invocation.configName = configFile;
  invocation.timeoutMs = task.timeoutMs;

  TlcRun run = runTlc(invocation);
  TlcVerdict verdict = parseTlcOutput(run, task.timeoutMs);
  if (!verdict.version.empty())
    result.checker.version = "TLC " + verdict.version + " (tla2tools.jar)";

  {
    SmallString<256> path(workDirectory);
    sys::path::append(path, "tlc.log");
    result.artifacts.push_back(artifact("tlc-log", "tlc.log", run.output));
  }

  ExplorationFacts exploration;
  exploration.exploredStates = verdict.generatedStates;
  exploration.exploredDepth = verdict.depth;

  switch (verdict.outcome) {
  case TlcOutcome::Completed: {
    // A completed exploration still has to respect the task's declared budget:
    // a run that went past it did not stay inside the scope the task declared.
    if (verdict.hasCounts && task.maxStates > 0 &&
        verdict.generatedStates > task.maxStates) {
      result.kind = ResultKind::Incomplete;
      exploration.stopReason =
          "state budget exhausted: the checker generated " +
          std::to_string(verdict.generatedStates) +
          " states, above the task's max_states of " +
          std::to_string(task.maxStates) +
          "; the declared budget does not cover the exploration, so this is "
          "not reported as bounded_proved";
      result.completion = exploration.stopReason;
      break;
    }
    if (verdict.hasDepth && task.maxDepth > 0 &&
        verdict.depth > task.maxDepth) {
      result.kind = ResultKind::Incomplete;
      exploration.stopReason =
          "depth budget exhausted: the complete state graph has depth " +
          std::to_string(verdict.depth) + ", above the task's max_depth of " +
          std::to_string(task.maxDepth) +
          "; the declared budget does not cover the exploration, so this is "
          "not reported as bounded_proved";
      result.completion = exploration.stopReason;
      break;
    }
    result.kind = ResultKind::BoundedProved;
    result.level = Level::BoundedProved;
    // A bounded conclusion states the range it covers, per value, so the core
    // can refuse inheritance outside it without reading the scope text.
    if (exploredBounds)
      *exploredBounds = std::move(bounded);
    result.completion =
        "TLC completed the exploration of the finite model: " +
        std::to_string(verdict.generatedStates) + " states generated, " +
        std::to_string(verdict.distinctStates) + " distinct, depth " +
        std::to_string(verdict.depth) +
        "; no violation of " + (tla.goal.invariants.empty()
                                    ? std::string("the declared goals")
                                    : parameterize(tla.goal.invariants)) +
        (tla.goal.properties.empty() ? "" : " and the temporal goal(s)") +
        " was found";
    break;
  }
  case TlcOutcome::Violated: {
    result.kind = ResultKind::Violated;
    exploration.stopReason = verdict.violation;
    if (verdict.initialViolation)
      result.completion =
          "TLC found a zero-step counterexample: " + verdict.violation +
          "; no declared operation was executed, so the model has no "
          "operation-boundary behaviour that could satisfy it";
    else
      result.completion =
          "TLC produced a counterexample inside the finite model: " +
          verdict.violation;
    for (auto [index, state] : llvm::enumerate(verdict.trace))
      exploration.trace.push_back(renderState(
          state, index + 1, model, tla,
          index == 0 ? nullptr : &verdict.trace[index - 1]));
    if (verdict.loopBack > 0)
      exploration.trace.push_back(
          "loop back to state " + std::to_string(verdict.loopBack) +
          " (the behavior from there repeats)");
    if (verdict.initialViolation && !exploration.trace.empty())
      exploration.trace.back() +=
          "  (zero-step counterexample: the invariant fails in the initial "
          "state, before any operation runs)";
    if (!exploration.trace.empty() &&
        verdict.trace.back().action == "Stuttering")
      exploration.trace.push_back(
          "loop: the model stutters in the last state; no declared operation "
          "changes the state, so the property is never reached");
    break;
  }
  case TlcOutcome::Incomplete: {
    result.kind = ResultKind::Incomplete;
    exploration.stopReason = verdict.stopReason;
    result.completion =
        "the exploration did not finish: " + verdict.stopReason;
    for (auto [index, state] : llvm::enumerate(verdict.trace))
      exploration.trace.push_back(renderState(
          state, index + 1, model, tla,
          index == 0 ? nullptr : &verdict.trace[index - 1]));
    break;
  }
  case TlcOutcome::ToolError: {
    result.kind = ResultKind::ToolError;
    exploration.stopReason = "the checker failed to run";
    result.completion =
        "the checker failed to run, which says nothing about the model";
    result.errors.push_back(verdict.error);
    break;
  }
  }

  result.exploration = std::move(exploration);
  return result;
}

} // namespace veryveri::tlc

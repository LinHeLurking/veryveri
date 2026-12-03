//===- Task.cpp - verification task protocol -----------------------------===//

#include "core/verification/Task.h"

using namespace llvm;
using namespace veryveri::verification;

StringRef veryveri::verification::toString(Level level) {
  switch (level) {
  case Level::None:
    return "none";
  case Level::Proved:
    return "proved";
  case Level::BoundedProved:
    return "bounded_proved";
  case Level::RuntimeChecked:
    return "runtime_checked";
  case Level::UnsafeProved:
    return "unsafe_proved";
  case Level::UnsafeBoundedProved:
    return "unsafe_bounded_proved";
  }
  llvm_unreachable("covered level");
}

std::optional<Level> veryveri::verification::levelFromString(StringRef text) {
  return StringSwitch<std::optional<Level>>(text)
      .Case("none", Level::None)
      .Case("proved", Level::Proved)
      .Case("bounded_proved", Level::BoundedProved)
      .Case("runtime_checked", Level::RuntimeChecked)
      .Case("unsafe_proved", Level::UnsafeProved)
      .Case("unsafe_bounded_proved", Level::UnsafeBoundedProved)
      .Default(std::nullopt);
}

unsigned veryveri::verification::strengthRank(Level level) {
  switch (level) {
  case Level::Proved:
    return 3;
  case Level::BoundedProved:
    return 2;
  case Level::RuntimeChecked:
    return 1;
  case Level::None:
  case Level::UnsafeProved:
  case Level::UnsafeBoundedProved:
    // Trusted declarations carry no machine-checked strength; they are gated
    // by the separate trust policy, never by this ranking.
    return 0;
  }
  llvm_unreachable("covered level");
}

StringRef veryveri::verification::toString(TaskKind kind) {
  switch (kind) {
  case TaskKind::Logic:
    return "logic";
  case TaskKind::Temporal:
    return "temporal";
  }
  llvm_unreachable("covered task kind");
}

StringRef veryveri::verification::toString(ExitKind kind) {
  switch (kind) {
  case ExitKind::Return:
    return "return";
  case ExitKind::Reject:
    return "reject";
  case ExitKind::Exit:
    return "exit";
  }
  llvm_unreachable("covered exit kind");
}

std::optional<ExitKind>
veryveri::verification::exitFromString(StringRef text) {
  return StringSwitch<std::optional<ExitKind>>(text)
      .Case("return", ExitKind::Return)
      .Case("reject", ExitKind::Reject)
      .Case("exit", ExitKind::Exit)
      .Default(std::nullopt);
}

static json::Object rangeToJSON(const SourceRange &range) {
  return json::Object{
      {"file", range.file},
      {"start", json::Object{{"line", range.startLine},
                             {"column", range.startColumn}}},
      {"end",
       json::Object{{"line", range.endLine}, {"column", range.endColumn}}},
  };
}

static SourceRange rangeFromJSON(const json::Object &object) {
  SourceRange range;
  if (auto file = object.getString("file"))
    range.file = file->str();
  if (auto *start = object.getObject("start")) {
    range.startLine = start->getInteger("line").value_or(0);
    range.startColumn = start->getInteger("column").value_or(0);
  }
  if (auto *end = object.getObject("end")) {
    range.endLine = end->getInteger("line").value_or(0);
    range.endColumn = end->getInteger("column").value_or(0);
  }
  return range;
}

json::Value veryveri::verification::toJSON(const Task &task) {
  json::Object object{
      {"schema", "veryveri.task"},
      {"version", 1},
      {"kind", toString(task.kind)},
      {"claim_id", task.header.claimId},
      {"source_digest", task.header.sourceDigest},
      {"module_digest", task.header.moduleDigest},
      {"origin", rangeToJSON(task.header.origin)},
      {"domain", task.header.domain},
      {"exit", toString(task.header.exit)},
      {"limits",
       json::Object{{"timeout_ms", task.header.limits.timeoutMs},
                    {"max_states", task.header.limits.maxStates},
                    {"max_depth", task.header.limits.maxDepth}}},
  };

  json::Array dependencies;
  for (const std::string &dependency : task.header.dependencies)
    dependencies.push_back(dependency);
  object["dependencies"] = std::move(dependencies);

  if (task.logic) {
    json::Array entry;
    for (const std::string &condition : task.logic->entryConditions)
      entry.push_back(condition);
    json::Array observations;
    for (const std::string &observation : task.logic->observations)
      observations.push_back(observation);

    object["logic"] = json::Object{
        {"function", task.logic->function},
        {"predicate", task.logic->predicate},
        {"predicate_text", task.logic->predicateText},
        {"entry_conditions", std::move(entry)},
        {"entry_condition_texts", [&] {
           json::Array texts;
           for (const std::string &text : task.logic->entryConditionTexts)
             texts.push_back(text);
           return texts;
         }()},
        {"observations", std::move(observations)},
        {"theorems", [&] {
           json::Array hints;
           for (const TheoremHint &hint : task.logic->theorems)
             hints.push_back(json::Object{{"claim_id", hint.claimId},
                                          {"function", hint.function},
                                          {"precondition", hint.precondition},
                                          {"postcondition", hint.postcondition}});
           return hints;
         }()},
    };
  }

  if (task.temporal) {
    json::Array operations;
    for (const std::string &operation : task.temporal->operations)
      operations.push_back(operation);
    json::Array environment;
    for (const std::string &action : task.temporal->environmentActions)
      environment.push_back(action);

    object["temporal"] = json::Object{
        {"model", task.temporal->model},
        {"initial", task.temporal->initial},
        {"operations", std::move(operations)},
        {"environment_actions", std::move(environment)},
        {"property", task.temporal->property},
        {"bounds", json::Object{{"lower", task.temporal->lowerBound},
                                {"upper", task.temporal->upperBound}}},
    };
  }

  return object;
}

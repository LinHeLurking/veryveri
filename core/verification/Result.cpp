//===- Result.cpp - backend result protocol ------------------------------===//

#include "core/verification/Result.h"

using namespace llvm;
using namespace veryveri::verification;

StringRef veryveri::verification::toString(ResultKind kind) {
  switch (kind) {
  case ResultKind::Proved:
    return "proved";
  case ResultKind::BoundedProved:
    return "bounded_proved";
  case ResultKind::RuntimeChecked:
    return "runtime_checked";
  case ResultKind::Declared:
    return "declared";
  case ResultKind::Violated:
    return "violated";
  case ResultKind::Unknown:
    return "unknown";
  case ResultKind::Incomplete:
    return "incomplete";
  case ResultKind::ToolError:
    return "tool_error";
  }
  llvm_unreachable("covered result kind");
}

std::optional<ResultKind>
veryveri::verification::resultKindFromString(StringRef text) {
  return StringSwitch<std::optional<ResultKind>>(text)
      .Case("proved", ResultKind::Proved)
      .Case("bounded_proved", ResultKind::BoundedProved)
      .Case("runtime_checked", ResultKind::RuntimeChecked)
      .Case("declared", ResultKind::Declared)
      .Case("violated", ResultKind::Violated)
      .Case("unknown", ResultKind::Unknown)
      .Case("incomplete", ResultKind::Incomplete)
      .Case("tool_error", ResultKind::ToolError)
      .Default(std::nullopt);
}

static json::Array stringsToJSON(const std::vector<std::string> &values) {
  json::Array array;
  for (const std::string &value : values)
    array.push_back(value);
  return array;
}

static std::vector<std::string> stringsFromJSON(const json::Array *array) {
  std::vector<std::string> values;
  if (!array)
    return values;
  for (const json::Value &value : *array)
    if (auto text = value.getAsString())
      values.push_back(text->str());
  return values;
}

static json::Array rangesToJSON(const std::vector<SourceRange> &ranges) {
  json::Array array;
  for (const SourceRange &range : ranges)
    array.push_back(json::Object{
        {"file", range.file},
        {"start", json::Object{{"line", range.startLine},
                               {"column", range.startColumn}}},
        {"end",
         json::Object{{"line", range.endLine}, {"column", range.endColumn}}},
    });
  return array;
}

json::Value veryveri::verification::toJSON(const BackendResult &result) {
  json::Object object{
      {"schema", "veryveri.result"},
      {"version", 1},
      {"claim_id", result.claimId},
      {"kind", toString(result.kind)},
      {"level", toString(result.level)},
      {"checker",
       json::Object{{"name", result.checker.name},
                    {"version", result.checker.version}}},
      {"scope", result.scope},
      {"completion", result.completion},
  };

  json::Array artifacts;
  for (const Artifact &artifact : result.artifacts)
    artifacts.push_back(json::Object{{"role", artifact.role},
                                     {"path", artifact.path},
                                     {"digest", artifact.digest}});
  object["artifacts"] = std::move(artifacts);

  if (result.proof) {
    object["proof"] = json::Object{
        {"theorem", result.proof->theorem},
        {"axioms", stringsToJSON(result.proof->axioms)},
        {"premises", stringsToJSON(result.proof->premises)},
        {"uncovered", stringsToJSON(result.proof->uncovered)},
    };
  }

  if (result.exploration) {
    object["exploration"] = json::Object{
        {"explored_states", result.exploration->exploredStates},
        {"explored_depth", result.exploration->exploredDepth},
        {"stop_reason", result.exploration->stopReason},
        {"trace", stringsToJSON(result.exploration->trace)},
    };
  }

  // Present exactly when a bounded check completed: a counterexample, a
  // stopped run or a tool error must not carry a range a caller could inherit.
  if (result.kind == ResultKind::BoundedProved) {
  json::Array bounds;
  for (const ValueBound &bound : result.bounds) {
    json::Object entry{{"variable", bound.variable}};
    if (bound.lower)
      entry["lower"] = *bound.lower;
    if (bound.upper)
      entry["upper"] = *bound.upper;
    bounds.push_back(std::move(entry));
  }
  object["bounds"] = std::move(bounds);
  }

  json::Array obligations;
  for (const Obligation &obligation : result.obligations)
    obligations.push_back(json::Object{
        {"what", obligation.what},
        {"locations", rangesToJSON(obligation.locations)},
        {"reason", obligation.reason},
    });
  object["obligations"] = std::move(obligations);

  json::Array paths;
  for (const PathFinding &path : result.paths)
    paths.push_back(json::Object{
        {"description", path.description},
        {"verdict", path.verdict},
        {"conditions", stringsToJSON(path.conditions)},
        {"callees", stringsToJSON(path.callees)},
    });
  object["paths"] = std::move(paths);
  object["assumptions"] = stringsToJSON(result.assumptions);
  object["coverage_gaps"] = stringsToJSON(result.coverageGaps);
  json::Array trusted;
  for (const TrustedScope &scope : result.trustedScopes)
    trusted.push_back(json::Object{{"location", scope.location},
                                   {"contract", scope.contract},
                                   {"audit_status", scope.auditStatus},
                                   {"digest", scope.digest},
                                   {"reason", scope.reason}});
  object["trusted_scopes"] = std::move(trusted);
  object["errors"] = stringsToJSON(result.errors);
  return object;
}

std::optional<BackendResult>
veryveri::verification::resultFromJSON(const json::Value &value) {
  auto *object = value.getAsObject();
  if (!object)
    return std::nullopt;

  BackendResult result;
  if (auto claim = object->getString("claim_id"))
    result.claimId = claim->str();
  if (auto kind = object->getString("kind"))
    result.kind = resultKindFromString(*kind).value_or(ResultKind::Unknown);
  if (auto level = object->getString("level"))
    result.level = levelFromString(*level).value_or(Level::None);
  if (auto *checker = object->getObject("checker")) {
    result.checker.name = checker->getString("name").value_or("").str();
    result.checker.version = checker->getString("version").value_or("").str();
  }
  result.scope = object->getString("scope").value_or("").str();
  result.completion = object->getString("completion").value_or("").str();

  if (auto *artifacts = object->getArray("artifacts")) {
    for (const json::Value &entry : *artifacts) {
      auto *entryObject = entry.getAsObject();
      if (!entryObject)
        continue;
      Artifact artifact;
      artifact.role = entryObject->getString("role").value_or("").str();
      artifact.path = entryObject->getString("path").value_or("").str();
      artifact.digest = entryObject->getString("digest").value_or("").str();
      result.artifacts.push_back(std::move(artifact));
    }
  }

  if (auto *proof = object->getObject("proof")) {
    ProofFacts facts;
    facts.theorem = proof->getString("theorem").value_or("").str();
    facts.axioms = stringsFromJSON(proof->getArray("axioms"));
    facts.premises = stringsFromJSON(proof->getArray("premises"));
    facts.uncovered = stringsFromJSON(proof->getArray("uncovered"));
    result.proof = std::move(facts);
  }

  if (auto *exploration = object->getObject("exploration")) {
    ExplorationFacts facts;
    facts.exploredStates = exploration->getInteger("explored_states").value_or(0);
    facts.exploredDepth = exploration->getInteger("explored_depth").value_or(0);
    facts.stopReason = exploration->getString("stop_reason").value_or("").str();
    facts.trace = stringsFromJSON(exploration->getArray("trace"));
    result.exploration = std::move(facts);
  }

  if (auto *obligations = object->getArray("obligations")) {
    for (const json::Value &entry : *obligations) {
      auto *entryObject = entry.getAsObject();
      if (!entryObject)
        continue;
      Obligation obligation;
      obligation.what = entryObject->getString("what").value_or("").str();
      obligation.reason = entryObject->getString("reason").value_or("").str();
      if (auto *locations = entryObject->getArray("locations")) {
        for (const json::Value &location : *locations) {
          if (auto *locationObject = location.getAsObject()) {
            SourceRange range;
            range.file = locationObject->getString("file").value_or("").str();
            if (auto *start = locationObject->getObject("start")) {
              range.startLine = start->getInteger("line").value_or(0);
              range.startColumn = start->getInteger("column").value_or(0);
            }
            if (auto *end = locationObject->getObject("end")) {
              range.endLine = end->getInteger("line").value_or(0);
              range.endColumn = end->getInteger("column").value_or(0);
            }
            obligation.locations.push_back(std::move(range));
          }
        }
      }
      result.obligations.push_back(std::move(obligation));
    }
  }

  if (auto *paths = object->getArray("paths")) {
    for (const json::Value &entry : *paths) {
      auto *pathObject = entry.getAsObject();
      if (!pathObject)
        continue;
      PathFinding path;
      path.description =
          pathObject->getString("description").value_or("").str();
      path.verdict = pathObject->getString("verdict").value_or("").str();
      path.conditions = stringsFromJSON(pathObject->getArray("conditions"));
      path.callees = stringsFromJSON(pathObject->getArray("callees"));
      result.paths.push_back(std::move(path));
    }
  }

  if (auto *bounds = object->getArray("bounds")) {
    for (const json::Value &entry : *bounds) {
      auto *object = entry.getAsObject();
      if (!object)
        continue;
      ValueBound bound;
      bound.variable = object->getString("variable").value_or("").str();
      if (auto lower = object->getInteger("lower"))
        bound.lower = *lower;
      if (auto upper = object->getInteger("upper"))
        bound.upper = *upper;
      result.bounds.push_back(std::move(bound));
    }
  }

  result.assumptions = stringsFromJSON(object->getArray("assumptions"));
  result.coverageGaps = stringsFromJSON(object->getArray("coverage_gaps"));
  if (auto *trusted = object->getArray("trusted_scopes")) {
    for (const json::Value &entry : *trusted) {
      if (auto *scope = entry.getAsObject()) {
        TrustedScope record;
        record.location = scope->getString("location").value_or("").str();
        record.contract = scope->getString("contract").value_or("").str();
        record.auditStatus =
            scope->getString("audit_status").value_or("").str();
        record.digest = scope->getString("digest").value_or("").str();
        record.reason = scope->getString("reason").value_or("").str();
        result.trustedScopes.push_back(std::move(record));
      } else if (auto text = entry.getAsString()) {
        // A backend that only names the scope still declares a trust boundary;
        // its audit state is "unknown", which strict policy treats as unapproved.
        TrustedScope record;
        record.location = text->str();
        record.auditStatus = "unknown";
        result.trustedScopes.push_back(std::move(record));
      }
    }
  }
  result.errors = stringsFromJSON(object->getArray("errors"));
  return result;
}

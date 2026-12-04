//===- TaskIO.cpp - reading task JSON, writing result JSON ----------------===//

#include "TaskIO.h"

#include "llvm/ADT/StringExtras.h"
#include "llvm/Support/FileSystem.h"
#include "llvm/Support/JSON.h"
#include "llvm/Support/MemoryBuffer.h"
#include "llvm/Support/raw_ostream.h"

using namespace llvm;
using namespace veryveri::verification;

namespace veryveri::lean {

namespace {

Error malformed(const Twine &message) {
  return createStringError(inconvertibleErrorCode(),
                           "task JSON: " + message);
}

uint32_t uintField(const json::Object &object, StringRef name,
                   uint32_t fallback) {
  if (std::optional<int64_t> value = object.getInteger(name))
    return static_cast<uint32_t>(*value);
  return fallback;
}

SourceRange rangeFromJSON(const json::Value *value) {
  SourceRange range;
  const json::Object *object = value ? value->getAsObject() : nullptr;
  if (!object)
    return range;
  if (std::optional<StringRef> file = object->getString("file"))
    range.file = file->str();
  if (const json::Object *start = object->getObject("start")) {
    range.startLine = uintField(*start, "line", 0);
    range.startColumn = uintField(*start, "column", 0);
  }
  if (const json::Object *end = object->getObject("end")) {
    range.endLine = uintField(*end, "line", 0);
    range.endColumn = uintField(*end, "column", 0);
  }
  return range;
}

} // namespace

Expected<Task> readTask(StringRef path) {
  auto buffer = MemoryBuffer::getFile(path);
  if (!buffer)
    return createStringError(inconvertibleErrorCode(),
                             "cannot read task file '" + path + "'");

  Expected<json::Value> parsed = json::parse((*buffer)->getBuffer());
  if (!parsed)
    return malformed(toString(parsed.takeError()));
  const json::Object *root = parsed->getAsObject();
  if (!root)
    return malformed("root is not an object");

  if (std::optional<StringRef> schema = root->getString("schema"))
    if (*schema != "veryveri.task")
      return malformed("unexpected schema '" + schema->str() + "'");

  Task task;
  task.header.claimId = root->getString("claim_id").value_or("").str();
  task.header.sourceDigest = root->getString("source_digest").value_or("").str();
  task.header.moduleDigest = root->getString("module_digest").value_or("").str();
  task.header.origin = rangeFromJSON(root->get("origin"));
  task.header.domain = root->getString("domain").value_or("").str();

  if (std::optional<StringRef> exit = root->getString("exit")) {
    std::optional<ExitKind> parsedExit = exitFromString(*exit);
    if (!parsedExit)
      return malformed("unknown exit '" + exit->str() + "'");
    task.header.exit = *parsedExit;
  }

  if (const json::Object *limits = root->getObject("limits")) {
    task.header.limits.timeoutMs = uintField(*limits, "timeout_ms", 300000);
    task.header.limits.maxStates = uintField(*limits, "max_states", 100000);
    task.header.limits.maxDepth = uintField(*limits, "max_depth", 100);
  }

  if (const json::Array *dependencies = root->getArray("dependencies"))
    for (const json::Value &dependency : *dependencies)
      if (std::optional<StringRef> text = dependency.getAsString())
        task.header.dependencies.push_back(text->str());

  if (std::optional<StringRef> kind = root->getString("kind"))
    if (*kind == "temporal") {
      task.kind = TaskKind::Temporal;
      return createStringError(inconvertibleErrorCode(),
                               "temporal tasks belong to the TLC backend");
    }
  task.kind = TaskKind::Logic;

  const json::Object *logic = root->getObject("logic");
  if (!logic)
    return malformed("logic task without a 'logic' payload");

  LogicPayload payload;
  payload.function = logic->getString("function").value_or("").str();
  payload.predicate = logic->getString("predicate").value_or("").str();
  if (const json::Array *entry = logic->getArray("entry_conditions"))
    for (const json::Value &condition : *entry)
      if (std::optional<StringRef> text = condition.getAsString())
        payload.entryConditions.push_back(text->str());
  if (const json::Array *observations = logic->getArray("observations"))
    for (const json::Value &observation : *observations)
      if (std::optional<StringRef> text = observation.getAsString())
        payload.observations.push_back(text->str());
  // Accepted summaries of the functions this claim calls.  The text fields are
  // labels; the module's clauses are the authoritative contract.
  if (const json::Array *theorems = logic->getArray("theorems"))
    for (const json::Value &entry : *theorems) {
      const json::Object *hint = entry.getAsObject();
      if (!hint)
        continue;
      verification::TheoremHint theorem;
      theorem.claimId = hint->getString("claim_id").value_or("").str();
      theorem.function = hint->getString("function").value_or("").str();
      theorem.precondition = hint->getString("precondition").value_or("").str();
      theorem.postcondition = hint->getString("postcondition").value_or("").str();
      payload.theorems.push_back(std::move(theorem));
    }
  task.logic = std::move(payload);

  return task;
}

Error writeResult(StringRef path, const BackendResult &result) {
  std::error_code ec;
  raw_fd_ostream stream(path, ec);
  if (ec)
    return createStringError(ec, "cannot write result file '" + path + "'");
  json::OStream out(stream, /*IndentSize=*/2);
  out.value(toJSON(result));
  stream << "\n";
  return Error::success();
}

std::string digestOf(StringRef data) {
  uint64_t hash = 1469598103934665603ull;
  for (unsigned char byte : data.bytes()) {
    hash ^= byte;
    hash *= 1099511628211ull;
  }
  return "fnv1a64:" + utohexstr(hash);
}

Expected<std::string> digestOfFile(StringRef path) {
  auto buffer = MemoryBuffer::getFile(path);
  if (!buffer)
    return createStringError(inconvertibleErrorCode(),
                             "cannot read '" + path + "' for its digest");
  return digestOf((*buffer)->getBuffer());
}

} // namespace veryveri::lean

// Round-trip and policy checks for the task/result protocol.  Backends are
// separate processes, so the JSON form is part of the contract: a field that
// does not survive the round trip is a field no backend can rely on.

#include "core/verification/Result.h"
#include "core/verification/Task.h"
#include "llvm/Support/JSON.h"
#include "llvm/Support/raw_ostream.h"

using namespace veryveri::verification;

static int failures = 0;

#define CHECK(condition)                                                       \
  do {                                                                         \
    if (!(condition)) {                                                        \
      llvm::errs() << __FILE__ << ':' << __LINE__ << ": check failed: "        \
                   << #condition << '\n';                                     \
      ++failures;                                                              \
    }                                                                          \
  } while (false)

static void checkStrengthOrder() {
  CHECK(strengthRank(Level::Proved) > strengthRank(Level::BoundedProved));
  CHECK(strengthRank(Level::BoundedProved) > strengthRank(Level::RuntimeChecked));
  // Trusted declarations are gated by policy, not by this ranking.
  CHECK(strengthRank(Level::UnsafeProved) == 0);
  CHECK(strengthRank(Level::UnsafeBoundedProved) == 0);
  for (Level level : {Level::None, Level::Proved, Level::BoundedProved,
                      Level::RuntimeChecked, Level::UnsafeProved,
                      Level::UnsafeBoundedProved}) {
    CHECK(levelFromString(toString(level)) == level);
  }
}

static void checkTaskRoundTrip() {
  Task task;
  task.header.claimId = "withdraw.ensure#1";
  task.header.sourceDigest = "sha256:abc";
  task.header.moduleDigest = "sha256:def";
  task.header.origin = {"ledger.py", 12, 4, 12, 40};
  task.header.domain = "0 <= amount <= balance";
  task.header.exit = ExitKind::Return;
  task.header.dependencies = {"Account.balance"};
  task.header.limits = {9000, 5000, 50};
  task.kind = TaskKind::Logic;
  task.logic =
      LogicPayload{"withdraw", "ensure@1:2", "x >= 0", {"%1", "%2"}, {"result"}};

  llvm::json::Value encoded = llvm::json::Value(toJSON(task));
  std::string text;
  llvm::raw_string_ostream os(text);
  os << encoded;
  os.flush();

  auto parsed = llvm::json::parse(text);
  CHECK(bool(parsed));
  auto *object = parsed ? parsed->getAsObject() : nullptr;
  CHECK(object != nullptr);
  if (!object)
    return;

  CHECK(object->getString("schema") == "veryveri.task");
  CHECK(object->getInteger("version") == 1);
  CHECK(object->getString("kind") == "logic");
  CHECK(object->getString("claim_id") == "withdraw.ensure#1");
  CHECK(object->getString("exit") == "return");
  CHECK(object->getString("domain") == "0 <= amount <= balance");

  auto *origin = object->getObject("origin");
  CHECK(origin && origin->getString("file") == "ledger.py");
  CHECK(origin && origin->getObject("start") &&
        origin->getObject("start")->getInteger("line") == 12);

  auto *logic = object->getObject("logic");
  CHECK(logic && logic->getString("function") == "withdraw");
  CHECK(logic && logic->getString("predicate") == "ensure@1:2");
  CHECK(logic && logic->getString("predicate_text") == "x >= 0");
  CHECK(logic && logic->getArray("entry_conditions") &&
        logic->getArray("entry_conditions")->size() == 2);

  auto *limits = object->getObject("limits");
  CHECK(limits && limits->getInteger("timeout_ms") == 9000);
  CHECK(limits && limits->getInteger("max_states") == 5000);
}

static void checkResultRoundTrip() {
  BackendResult result;
  result.claimId = "withdraw.ensure#1";
  result.kind = ResultKind::Proved;
  result.level = Level::Proved;
  result.checker = {"lean", "4.36.0"};
  result.scope = "0 <= amount <= balance";
  result.completion = "complete";
  result.artifacts.push_back({"theorem", "artifacts/withdraw.lean", "sha256:1"});
  result.proof = ProofFacts{"withdraw_ensure_1", {"propext"}, {"h_domain"}, {}};
  result.coverageGaps = {"exceptional exits"};
  result.paths.push_back({"then-edge of cf.cond_br at b.cpp:7:3", "proved", {"x > 0"}, {"A", "B", "C"}});
  result.paths.push_back({"else-edge of cf.cond_br at b.cpp:7:3", "violated", {"not (x > 0)"}, {"A", "B", "D"}});
  result.trustedScopes.push_back(
      {"native_bridge.py:84", "ensure normalized(result)", "approved",
       "sha256:scope", "native code"});
  result.obligations.push_back(
      Obligation{"result >= 0", {{"ledger.py", 20, 3, 20, 9}}, "no case"});

  llvm::json::Value encoded = llvm::json::Value(toJSON(result));
  std::string text;
  llvm::raw_string_ostream os(text);
  os << encoded;
  os.flush();

  auto parsed = llvm::json::parse(text);
  CHECK(bool(parsed));
  if (!parsed)
    return;
  auto decoded = resultFromJSON(*parsed);
  CHECK(decoded.has_value());
  if (!decoded)
    return;

  CHECK(decoded->claimId == result.claimId);
  CHECK(decoded->kind == ResultKind::Proved);
  CHECK(decoded->level == Level::Proved);
  CHECK(decoded->checker.name == "lean");
  CHECK(decoded->checker.version == "4.36.0");
  CHECK(decoded->proof.has_value());
  CHECK(decoded->proof && decoded->proof->theorem == "withdraw_ensure_1");
  CHECK(decoded->proof && decoded->proof->axioms.size() == 1);
  CHECK(decoded->obligations.size() == 1);
  CHECK(decoded->obligations[0].locations.size() == 1);
  CHECK(decoded->obligations[0].locations[0].startLine == 20);
  CHECK(decoded->coverageGaps.size() == 1);
  CHECK(decoded->trustedScopes.size() == 1);
  CHECK(decoded->paths.size() == 2);
  CHECK(decoded->paths.size() == 2 && decoded->paths[0].callees.size() == 3);
  CHECK(decoded->paths.size() == 2 && decoded->paths[0].conditions.size() == 1);
  CHECK(decoded->paths.size() == 2 && decoded->paths[1].verdict == "violated");
}

static void checkKindStrings() {
  for (ResultKind kind :
       {ResultKind::Proved, ResultKind::BoundedProved,
        ResultKind::RuntimeChecked, ResultKind::Declared,
        ResultKind::Violated, ResultKind::Unknown,
        ResultKind::Incomplete, ResultKind::ToolError})
    CHECK(resultKindFromString(toString(kind)) == kind);
  CHECK(!resultKindFromString("accepted").has_value());
}

int main() {
  checkStrengthOrder();
  checkTaskRoundTrip();
  checkResultRoundTrip();
  checkKindStrings();
  if (failures) {
    llvm::errs() << failures << " protocol check(s) failed\n";
    return 1;
  }
  llvm::outs() << "protocol checks passed\n";
  return 0;
}

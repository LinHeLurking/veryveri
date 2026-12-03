// Published facts: a conclusion is recorded only after a checker accepted or
// refuted it, and two facts that contradict each other stop the run.

#include "core/proofs/TheoremIndex.h"
#include "llvm/Support/raw_ostream.h"

using namespace veryveri::proofs;

static int failures = 0;

#define CHECK(condition)                                                       \
  do {                                                                         \
    if (!(condition)) {                                                        \
      llvm::errs() << __FILE__ << ':' << __LINE__ << ": check failed: "        \
                   << #condition << '\n';                                     \
      ++failures;                                                              \
    }                                                                          \
  } while (false)

static Theorem fact(llvm::StringRef id, bool accepted, bool refuted,
                    llvm::StringRef function = "f",
                    llvm::StringRef judgment = "result >= 0",
                    llvm::StringRef domain = "x >= 0") {
  Theorem theorem;
  theorem.claimId = id.str();
  theorem.function = function.str();
  theorem.judgment = judgment.str();
  theorem.domain = domain.str();
  theorem.level = accepted ? "proved" : "none";
  theorem.accepted = accepted;
  theorem.refuted = refuted;
  theorem.location = {"ledger.py", 12, 3, 12, 20};
  return theorem;
}

static void checkUnresolvedClaimsAreNotFacts() {
  TheoremIndex index;
  index.publish(fact("f#ensure1", false, false));
  CHECK(index.size() == 0);
  CHECK(index.accepted().empty());
  CHECK(index.conflicts().empty());
}

static void checkAcceptedAndRefutedConflict() {
  TheoremIndex index;
  index.publish(fact("f#ensure1", true, false));
  index.publish(fact("f#ensure2", false, true));
  std::vector<Conflict> conflicts = index.conflicts();
  CHECK(conflicts.size() == 1);
  if (!conflicts.empty()) {
    CHECK(conflicts[0].first.claimId == "f#ensure1");
    CHECK(conflicts[0].second.claimId == "f#ensure2");
    CHECK(conflicts[0].reason.find("@f") != std::string::npos);
  }
}

static void checkIndependentFactsDoNotConflict() {
  TheoremIndex index;
  // Different domain: a proof on x >= 0 does not contradict a refutation on
  // the full domain.
  index.publish(fact("f#ensure1", true, false, "f", "result >= 0", "x >= 0"));
  index.publish(fact("f#ensure2", false, true, "f", "result >= 0", "true"));
  // Different judgment about the same function.
  index.publish(fact("f#ensure3", false, true, "f", "result > 0", "x >= 0"));
  // Different function, same judgment.
  index.publish(fact("g#ensure1", false, true, "g", "result >= 0", "x >= 0"));
  CHECK(index.conflicts().empty());
  CHECK(index.size() == 4);
  CHECK(index.accepted().size() == 1);
}

static void checkTwoRefutationsAreNotAConflict() {
  TheoremIndex index;
  index.publish(fact("f#ensure1", false, true));
  index.publish(fact("f#ensure2", false, true));
  CHECK(index.conflicts().empty());
}

static void checkLookupIsPerFunction() {
  TheoremIndex index;
  index.publish(fact("f#ensure1", true, false, "f"));
  index.publish(fact("g#ensure1", true, false, "g"));
  index.publish(fact("g#ensure2", true, false, "g"));
  CHECK(index.lookup("f").size() == 1);
  CHECK(index.lookup("g").size() == 2);
  CHECK(index.lookup("missing").empty());
}

int main() {
  checkUnresolvedClaimsAreNotFacts();
  checkAcceptedAndRefutedConflict();
  checkIndependentFactsDoNotConflict();
  checkTwoRefutationsAreNotAConflict();
  checkLookupIsPerFunction();
  if (failures) {
    llvm::errs() << failures << " theorem index check(s) failed\n";
    return 1;
  }
  llvm::outs() << "theorem index checks passed\n";
  return 0;
}

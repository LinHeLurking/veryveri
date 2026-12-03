// Acceptance checks for §6 of the design: strength and trust are two
// independent judgments, and a downgrade accumulates along the dependency
// chain instead of being forgiven at each call edge.

#include "core/evidence/Evidence.h"
#include "llvm/Support/raw_ostream.h"

using namespace veryveri::verification;
using namespace veryveri::evidence;

static int failures = 0;

#define CHECK(condition)                                                       \
  do {                                                                         \
    if (!(condition)) {                                                        \
      llvm::errs() << __FILE__ << ':' << __LINE__ << ": check failed: "        \
                   << #condition << '\n';                                     \
      ++failures;                                                              \
    }                                                                          \
  } while (false)

static GateInput baseInput(Level target, Level own) {
  GateInput input;
  input.target = target;
  input.own = own;
  return input;
}

static void checkExactTargetIsSatisfied() {
  GateInput input = baseInput(Level::BoundedProved, Level::BoundedProved);
  input.maxDowngrade = 0;
  GateOutcome outcome = gate(input);
  CHECK(outcome.result == PolicyResult::Satisfied);
  CHECK(outcome.effective == Level::BoundedProved);
  CHECK(outcome.satisfied);
}

static void checkDowngradeBudget() {
  GateInput input = baseInput(Level::BoundedProved, Level::RuntimeChecked);
  input.maxDowngrade = 0;
  GateOutcome denied = gate(input);
  CHECK(denied.result == PolicyResult::Violated);
  CHECK(denied.effective == Level::RuntimeChecked);
  CHECK(!denied.satisfied);

  input.maxDowngrade = 1;
  GateOutcome allowed = gate(input);
  CHECK(allowed.result == PolicyResult::AcceptedWithDowngrade);
  // The actual level is not rewritten to the target by the gate.
  CHECK(allowed.effective == Level::RuntimeChecked);
  CHECK(allowed.satisfied);
}

static void checkDowngradeAccumulates() {
  // A is proved, its necessary dependency B is bounded, B's is runtime-checked.
  GateInput input = baseInput(Level::Proved, Level::Proved);
  input.dependencies = {Level::BoundedProved, Level::RuntimeChecked};
  input.maxDowngrade = 1;
  GateOutcome outcome = gate(input);
  CHECK(outcome.effective == Level::RuntimeChecked);
  // Two ranks below the target: the per-edge check cannot let it through.
  CHECK(outcome.result == PolicyResult::Violated);
  CHECK(!outcome.satisfied);
}

static void checkCounterexampleWins() {
  GateInput input = baseInput(Level::Proved, Level::Proved);
  input.maxDowngrade = 3;
  input.counterexample = true;
  GateOutcome outcome = gate(input);
  CHECK(outcome.result == PolicyResult::Violated);
  CHECK(!outcome.satisfied);
}

static void checkUnknownAndToolErrorStayDistinct() {
  GateInput unknown = baseInput(Level::Proved, Level::None);
  unknown.unresolved = true;
  CHECK(gate(unknown).result == PolicyResult::Unknown);

  GateInput tool = baseInput(Level::Proved, Level::None);
  tool.toolError = true;
  CHECK(gate(tool).result == PolicyResult::ToolError);
}

static void checkUnsafeIsTrustNotStrength() {
  GateInput input = baseInput(Level::Proved, Level::UnsafeProved);
  input.trust = TrustPolicy::Allow;
  GateOutcome allowed = gate(input);
  CHECK(allowed.result == PolicyResult::Unsafe);
  // A trusted declaration carries no strength rank and does not satisfy the
  // strength gate; consumers decide separately.
  CHECK(strengthRank(allowed.effective) == 0);

  input.trust = TrustPolicy::Deny;
  CHECK(gate(input).result == PolicyResult::Violated);
}

static void checkTrustDeniedForDependencies() {
  GateInput input = baseInput(Level::Proved, Level::Proved);
  input.trust = TrustPolicy::Deny;
  input.trustedScopes = {{"sha256:scope", "approved"}};
  GateOutcome outcome = gate(input);
  CHECK(outcome.result == PolicyResult::Violated);
  CHECK(!outcome.satisfied);
}

static void checkUnsafeAllowsCallerProof() {
  // A caller may prove its own claim while depending on an approved unsafe
  // declaration; the trust gate, not the strength rank, decides acceptance.
  GateInput input = baseInput(Level::BoundedProved, Level::BoundedProved);
  input.trust = TrustPolicy::Allow;
  input.trustedScopes = {{"sha256:scope", "approved"}};
  input.dependencies = {Level::BoundedProved};
  GateOutcome outcome = gate(input);
  CHECK(outcome.result == PolicyResult::Satisfied);
  CHECK(outcome.effective == Level::BoundedProved);
}

static void checkStrictTrustPolicy() {
  // Strict mode accepts an approved audit whose digest matches the content,
  // and refuses a pending one or a record with no digest at all.
  GateInput input = baseInput(Level::BoundedProved, Level::BoundedProved);
  input.trust = TrustPolicy::Strict;

  input.trustedScopes = {{"sha256:scope", "approved"}};
  CHECK(gate(input).result == PolicyResult::Satisfied);

  input.trustedScopes = {{"sha256:scope", "pending"}};
  CHECK(gate(input).result == PolicyResult::Violated);

  input.trustedScopes = {{"", "approved"}};
  CHECK(gate(input).result == PolicyResult::Violated);

  input.trustedScopes = {};
  CHECK(gate(input).result == PolicyResult::Satisfied);
}

static void checkUnsafeNeedsAnApprovedAuditUnderStrictPolicy() {
  GateInput input = baseInput(Level::BoundedProved, Level::UnsafeProved);
  input.trust = TrustPolicy::Strict;
  // No audit record: strict mode refuses.
  CHECK(gate(input).result == PolicyResult::Violated);

  // An approved audit for the current content is exactly what strict mode
  // accepts; the declaration is then a premise, not a proof.
  input.trustedScopes = {{"sha256:scope", "approved"}};
  CHECK(gate(input).result == PolicyResult::Unsafe);

  input.trust = TrustPolicy::Allow;
  CHECK(gate(input).result == PolicyResult::Unsafe);
  input.trust = TrustPolicy::Deny;
  CHECK(gate(input).result == PolicyResult::Violated);
}

int main() {
  checkExactTargetIsSatisfied();
  checkDowngradeBudget();
  checkDowngradeAccumulates();
  checkCounterexampleWins();
  checkUnknownAndToolErrorStayDistinct();
  checkUnsafeIsTrustNotStrength();
  checkTrustDeniedForDependencies();
  checkUnsafeAllowsCallerProof();
  checkStrictTrustPolicy();
  checkUnsafeNeedsAnApprovedAuditUnderStrictPolicy();
  if (failures) {
    llvm::errs() << failures << " evidence check(s) failed\n";
    return 1;
  }
  llvm::outs() << "evidence checks passed\n";
  return 0;
}

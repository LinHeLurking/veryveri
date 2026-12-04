// Bootstrap: the specification of `gate`, the function that decides whether a
// claim may be reported as verified.  This file does not sample the function;
// it states the properties the function must have for every input, and the
// checker must establish them from the source.
//
// Only headers are included: the frontend follows the calls into
// core/evidence/Evidence.cpp and core/verification/Task.cpp through the
// project's compilation database.
//
// The specification answers one question: may a claim be reported as verified?
// A gate that says yes too easily makes every downstream report worthless, so
// the properties below are about what "yes" must mean.

#include "core/evidence/Evidence.h"
#include "core/verification/Task.h"

#include <veryveri/verification.h>

using veryveri::evidence::GateInput;
using veryveri::evidence::GateOutcome;
using veryveri::evidence::PolicyResult;
using veryveri::evidence::TrustPolicy;
using veryveri::evidence::gate;
using veryveri::verification::strengthRank;

// S1. Soundness of acceptance: a claim is only reported as verified when the
// evidence behind it, plus the downgrade budget, actually reaches the target.
// This is the property the whole report rests on - "satisfied" must mean the
// gate did not wave through something weaker than the caller asked for.
V_VERIFY_PROPERTY("acceptance requires the evidence to reach the target", (GateInput input)) {
  GateOutcome outcome = gate(input);
  V_REQUIRE(outcome.satisfied);
  V_ENSURE(strengthRank(input.target) <=
           strengthRank(outcome.effective) + input.maxDowngrade);
}

// S2. A refuted or unchecked claim is never accepted.  Acceptance must rest on
// evidence that was actually produced, so neither a counterexample nor a
// checker that failed to run may end in "satisfied".
V_VERIFY_PROPERTY("a refuted or unchecked claim is never accepted", (GateInput input)) {
  GateOutcome outcome = gate(input);
  V_REQUIRE(input.counterexample || input.toolError);
  V_ENSURE(!outcome.satisfied);
}

// S3. A concrete counterexample settles the claim: it is a violation, not
// merely "not accepted", so a reader is never left guessing which of the two
// happened.
V_VERIFY_PROPERTY("a counterexample is a violation", (GateInput input)) {
  V_REQUIRE(input.counterexample);
  GateOutcome outcome = gate(input);
  V_ENSURE(outcome.result == PolicyResult::Violated);
}

// S4. A checker that could not run says nothing about the program: it is
// reported as a tool error, never as a verdict on the claim.
V_VERIFY_PROPERTY("a checker failure is never a verdict", (GateInput input)) {
  V_REQUIRE(input.toolError);
  V_REQUIRE(!input.counterexample);
  GateOutcome outcome = gate(input);
  V_ENSURE(outcome.result == PolicyResult::ToolError);
}

// S5. The effective level is the weakest link: whatever the dependencies
// contribute, the gate may not claim stronger evidence than the claim itself
// produced.  (The other half - that it is no stronger than any single
// dependency - quantifies over the list and is stated separately.)
V_VERIFY_PROPERTY("the effective level is never stronger than the claim's own", (GateInput input)) {
  GateOutcome outcome = gate(input);
  V_ENSURE(strengthRank(outcome.effective) <= strengthRank(input.own));
}

// S7. Completeness of rejection and acceptance: the gate accepts exactly when
// the evidence, plus the budget, reaches the target - nothing is rejected for
// a reason the report does not name.  This is the direction S1 does not give:
// S1 says an acceptance is deserved, S7 says a deserved acceptance happens.
V_VERIFY_PROPERTY("evidence that reaches the target is accepted", (GateInput input)) {
  V_REQUIRE(!input.counterexample);
  V_REQUIRE(!input.toolError);
  V_REQUIRE(!input.unresolved);
  V_REQUIRE(input.trust == TrustPolicy::Allow);
  V_REQUIRE(input.trustedScopes.empty());
  V_REQUIRE(strengthRank(input.target) <=
            strengthRank(input.own) + input.maxDowngrade);
  GateOutcome outcome = gate(input);
  V_ENSURE(outcome.result == PolicyResult::Satisfied ||
           outcome.result == PolicyResult::AcceptedWithDowngrade);
}

// S6. Trust is not strength: whatever a declaration claims, a policy that
// denies it must produce a violation rather than an acceptance.
V_VERIFY_PROPERTY("a denied declaration is a violation", (GateInput input)) {
  V_REQUIRE(input.trust == TrustPolicy::Deny);
  V_REQUIRE(!input.trustedScopes.empty());
  V_REQUIRE(!input.counterexample);
  V_REQUIRE(!input.toolError);
  GateOutcome outcome = gate(input);
  V_ENSURE(outcome.result == PolicyResult::Violated);
}

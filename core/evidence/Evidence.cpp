//===- Evidence.cpp - evidence composition and gating --------------------===//

#include "core/evidence/Evidence.h"

#include <algorithm>

using namespace llvm;
using namespace veryveri::verification;
using namespace veryveri::evidence;

StringRef veryveri::evidence::toString(PolicyResult result) {
  switch (result) {
  case PolicyResult::Satisfied:
    return "satisfied";
  case PolicyResult::AcceptedWithDowngrade:
    return "accepted_with_downgrade";
  case PolicyResult::Unsafe:
    return "unsafe";
  case PolicyResult::Violated:
    return "violated";
  case PolicyResult::Unknown:
    return "unknown";
  case PolicyResult::ToolError:
    return "tool_error";
  }
  llvm_unreachable("covered policy result");
}

static bool isUnsafe(Level level) {
  return level == Level::UnsafeProved || level == Level::UnsafeBoundedProved;
}

static StringRef describe(Level level) { return toString(level); }

GateOutcome veryveri::evidence::gate(const GateInput &input) {
  GateOutcome outcome;

  // A concrete counterexample settles the claim, whatever the rest of the
  // analysis says about other paths.
  if (input.counterexample) {
    outcome.result = PolicyResult::Violated;
    outcome.reasons.push_back("a concrete counterexample was found");
    return outcome;
  }

  // A checker that could not run says nothing about the program.
  if (input.toolError) {
    outcome.result = PolicyResult::ToolError;
    outcome.reasons.push_back("the checker failed to run");
    return outcome;
  }

  // Strength: own result, weakened by every dependency actually used.
  Level effective = input.own;
  for (Level dependency : input.dependencies)
    if (strengthRank(dependency) < strengthRank(effective))
      effective = dependency;
  outcome.effective = effective;

  if (input.unresolved || (!isUnsafe(effective) && strengthRank(effective) == 0 &&
                           !input.dependencies.empty())) {
    outcome.result = PolicyResult::Unknown;
    outcome.reasons.push_back(
        "the analysis did not reach a conclusion for this claim");
    return outcome;
  }

  // Trust: an unchecked declaration is a premise, and premises are gated
  // separately from strength.  This gate never turns trust into proof.
  if (!input.trustedScopes.empty() && input.trust == TrustPolicy::Deny) {
    outcome.result = PolicyResult::Violated;
    outcome.reasons.push_back(
        "the proof relies on trusted declarations that the policy denies");
    return outcome;
  }

  if (input.trust == TrustPolicy::Strict) {
    for (const AuditRecord &scope : input.trustedScopes) {
      if (scope.status != "approved" || scope.digest.empty()) {
        outcome.result = PolicyResult::Violated;
        outcome.reasons.push_back(
            "a trusted declaration has no approved audit for its current "
            "content");
        return outcome;
      }
    }
  }

  if (isUnsafe(effective)) {
    // A trusted claim must name the boundary it rests on; without a scope there
    // is nothing to audit.
    if (input.trust == TrustPolicy::Strict && input.trustedScopes.empty()) {
      outcome.result = PolicyResult::Violated;
      outcome.reasons.push_back(
          "the trusted declaration names no scope to audit");
      return outcome;
    }
    // Strict mode has already refused unaudited scopes above; an approved
    // declaration is exactly what it is willing to accept.
    if (input.trust == TrustPolicy::Deny) {
      outcome.result = PolicyResult::Violated;
      outcome.reasons.push_back("trusted declarations are denied by policy");
      return outcome;
    }
    outcome.result = PolicyResult::Unsafe;
    return outcome;
  }

  if (strengthRank(effective) == 0) {
    outcome.result = PolicyResult::Unknown;
    outcome.reasons.push_back("no evidence was produced for this claim");
    return outcome;
  }

  int distance = static_cast<int>(strengthRank(input.target)) -
                 static_cast<int>(strengthRank(effective));
  if (distance <= 0) {
    outcome.result = PolicyResult::Satisfied;
    outcome.satisfied = true;
    return outcome;
  }

  if (input.maxDowngrade >= distance) {
    outcome.result = PolicyResult::AcceptedWithDowngrade;
    outcome.satisfied = true;
    outcome.reasons.push_back(std::string("target ") +
                              describe(input.target).str() + " was reached as " +
                              describe(effective).str() +
                              " within a downgrade budget of " +
                              std::to_string(input.maxDowngrade));
    return outcome;
  }

  outcome.result = PolicyResult::Violated;
  outcome.reasons.push_back(std::string("target ") +
                            describe(input.target).str() +
                            " requires a stronger level than " +
                            describe(effective).str() +
                            " within a downgrade budget of " +
                            std::to_string(input.maxDowngrade));
  return outcome;
}

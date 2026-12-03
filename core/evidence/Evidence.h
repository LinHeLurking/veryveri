//===- Evidence.h - evidence, gating and the report model --------*- C++ -*-===//
//
// Evidence is the answer to "what does this result mean for this claim".
// Strength and trust are two independent judgments:
//
//   strength: rank(effective) >= rank(target) - max_downgrade
//   trust:    every unsafe dependency is allowed by the trust policy
//
// `effective` is the minimum over the claim's own result and the effective
// level of every dependency it actually used, so a downgrade accumulates along
// the dependency chain instead of being forgiven at each edge.
//
//===----------------------------------------------------------------------===//

#ifndef VERYVERI_CORE_EVIDENCE_EVIDENCE_H
#define VERYVERI_CORE_EVIDENCE_EVIDENCE_H

#include "core/verification/Result.h"
#include "core/verification/Task.h"

#include <map>
#include <optional>
#include <string>
#include <vector>

namespace veryveri::evidence {

using verification::Level;
using verification::SourceRange;

/// The gate's verdict for one claim.
enum class PolicyResult {
  Satisfied,
  AcceptedWithDowngrade,
  Unsafe,
  Violated,
  Unknown,
  ToolError,
};

llvm::StringRef toString(PolicyResult result);

/// What the project allows an unsafe declaration to be used for.
enum class TrustPolicy {
  /// Trusted declarations are allowed and shown in the report.
  Allow,
  /// Trusted declarations are refused outright.
  Deny,
  /// Trusted declarations are allowed only when their audit is approved and
  /// matches the current content digest.
  Strict,
};

struct AuditRecord {
  /// Content digest of the trusted scope when it was audited.
  std::string digest;
  std::string status; // "approved", "pending", "stale"
};

/// One claim's evidence, from which the report is rendered.
struct Evidence {
  std::string claimId;
  std::string judgment;
  SourceRange origin;
  std::string pathCondition;
  std::string applicability;
  Level target = Level::BoundedProved;
  Level ownLevel = Level::None;
  Level effectiveLevel = Level::None;
  PolicyResult policyResult = PolicyResult::Unknown;
  std::string scope;
  std::vector<std::string> assumptions;
  std::vector<std::string> dependencies;
  std::vector<AuditRecord> trustedScopes;
  /// One line per trusted boundary this claim depends on, nearest first.
  std::vector<std::string> riskPaths;
  std::vector<std::string> coverageGaps;
  std::vector<std::string> obligations;
  std::string counterexample;
  std::string bounds;
  std::string completion;
  std::string backendArtifact;
  std::string checker;
};

struct GateInput {
  Level target = Level::BoundedProved;
  Level own = Level::None;
  /// Effective level of each dependency the claim actually used.
  std::vector<Level> dependencies;
  int maxDowngrade = 1;
  TrustPolicy trust = TrustPolicy::Allow;
  /// Trusted scopes this claim relies on, with their audit state.
  std::vector<AuditRecord> trustedScopes;
  /// True when the backend itself found a counterexample.
  bool counterexample = false;
  /// True when the backend could not finish (timeout, budget) or reported a
  /// coverage gap that leaves the claim unresolved.
  bool unresolved = false;
  /// True when the backend failed to run at all.
  bool toolError = false;
};

struct GateOutcome {
  PolicyResult result = PolicyResult::Unknown;
  Level effective = Level::None;
  bool satisfied = false;
  std::vector<std::string> reasons;
};

/// Engineering gate: strength first, then trust.  Both must hold.
GateOutcome gate(const GateInput &input);

} // namespace veryveri::evidence

#endif // VERYVERI_CORE_EVIDENCE_EVIDENCE_H

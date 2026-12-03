//===- TheoremIndex.h - published facts and their consistency ------*- C++ -*-===//
//
// A claim's conclusion becomes a published fact only after the checker accepted
// it.  The index keeps those facts so the report can say which ones exist, and
// so two claims about the same function and the same judgment cannot quietly
// disagree: one proved and one refuted means either a frontend lowered the same
// source twice, or a checker answered twice, and both are defects that must
// stop the run rather than appear as two lines in a report.
//
// This is the bookkeeping half of the design's proof composition: a theorem is
// published only when it was checked, it is keyed by the function it describes
// and the judgment it establishes, and a conflict is a hard error.  Reusing a
// theorem at a call site requires substituting arguments and is a backend
// concern; what the core owes is the record and the refusal.
//
//===----------------------------------------------------------------------===//

#ifndef VERYVERI_CORE_PROOFS_THEOREM_INDEX_H
#define VERYVERI_CORE_PROOFS_THEOREM_INDEX_H

#include "core/verification/Task.h"

#include <string>
#include <vector>

namespace veryveri::proofs {

using verification::SourceRange;

/// What a claim established, in the terms the index matches on.
struct Theorem {
  std::string claimId;
  /// The function the judgment is about.
  std::string function;
  /// The judgment as the developer wrote it, normalised for matching: the
  /// clause text, not its source spelling.
  std::string judgment;
  /// The declared input domain the conclusion holds on.
  std::string domain;
  /// The level the checker reached.
  std::string level;
  /// True when the run accepted the claim (proved or an accepted downgrade).
  bool accepted = false;
  /// True when the run refuted the claim.
  bool refuted = false;
  SourceRange location;
};

/// Two published facts that cannot both be true.
struct Conflict {
  Theorem first;
  Theorem second;
  std::string reason;
};

class TheoremIndex {
public:
  /// Records one conclusion.  A claim that was neither accepted nor refuted
  /// (unknown, incomplete, tool error) is not a fact and is not recorded.
  void publish(Theorem theorem);

  /// Facts about one function, in publication order.
  std::vector<const Theorem *> lookup(llvm::StringRef function) const;

  /// Every conflict between published facts.
  std::vector<Conflict> conflicts() const;

  /// Facts that were accepted, in publication order.
  std::vector<const Theorem *> accepted() const;

  /// Every published fact, including refutations, in publication order.
  const std::vector<Theorem> &all() const { return theorems_; }

  size_t size() const { return theorems_.size(); }

private:
  std::vector<Theorem> theorems_;
};

} // namespace veryveri::proofs

#endif // VERYVERI_CORE_PROOFS_THEOREM_INDEX_H

//===- TheoremIndex.cpp ---------------------------------------------------===//

#include "core/proofs/TheoremIndex.h"

using namespace veryveri::proofs;

void TheoremIndex::publish(Theorem theorem) {
  if (!theorem.accepted && !theorem.refuted)
    return;
  theorems_.push_back(std::move(theorem));
}

std::vector<const Theorem *>
TheoremIndex::lookup(llvm::StringRef function) const {
  std::vector<const Theorem *> found;
  for (const Theorem &theorem : theorems_)
    if (theorem.function == function)
      found.push_back(&theorem);
  return found;
}

std::vector<const Theorem *> TheoremIndex::accepted() const {
  std::vector<const Theorem *> found;
  for (const Theorem &theorem : theorems_)
    if (theorem.accepted)
      found.push_back(&theorem);
  return found;
}

std::vector<Conflict> TheoremIndex::conflicts() const {
  std::vector<Conflict> found;
  for (size_t i = 0; i < theorems_.size(); ++i) {
    for (size_t j = i + 1; j < theorems_.size(); ++j) {
      const Theorem &left = theorems_[i];
      const Theorem &right = theorems_[j];
      // Only facts about the same function, the same judgment on the same
      // domain can contradict each other.  Two different judgments about one
      // function are independent; a weaker domain is not the same claim.
      if (left.function != right.function || left.judgment != right.judgment ||
          left.domain != right.domain)
        continue;
      if (!(left.accepted && right.refuted) && !(left.refuted && right.accepted))
        continue;
      Conflict conflict;
      conflict.first = left;
      conflict.second = right;
      conflict.reason =
          "the same judgment about @" + left.function +
          " was both accepted and refuted; one of the two conclusions came "
          "from a different lowering or a different checker answer";
      found.push_back(std::move(conflict));
    }
  }
  return found;
}

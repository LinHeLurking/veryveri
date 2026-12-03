// std::vector is a sequence value: a record may hold one, a default-constructed
// record takes its default member initialisers, push_back/empty/size are
// operations on the value, and a range-based for that carries one variable is a
// fold.  A loop that can leave early is not a fold and must stay a located gap.

#include <veryveri/verification.h>

#include <vector>

struct Ledger {
  std::vector<int> levels;
  int floor = 0;
  bool open = true;
};

// The weakest element: one carried value, no early exit -> vv.fold.
int weakest(const Ledger &ledger, int start) {
  int least = start;
  for (int level : ledger.levels)
    if (level < least)
      least = level;
  return least;
}

// push_back rebinds the field; empty() is a length test.
Ledger record(Ledger ledger, int level) {
  if (ledger.levels.empty())
    ledger.floor = level;
  ledger.levels.push_back(level);
  return ledger;
}

// Default construction: every field comes from its initialiser, the vector is
// the empty sequence.
Ledger fresh() {
  Ledger ledger;
  return ledger;
}

// size() is the length of the sequence.
bool has_levels(const Ledger &ledger) { return !ledger.levels.empty() && ledger.levels.size() > 0; }

// An early return inside the loop: not a fold, so it is an explicit gap at the
// loop and nothing is approximated.
int first_negative(const Ledger &ledger) {
  for (int level : ledger.levels) {
    if (level < 0)
      return level;
  }
  return 0;
}

V_VERIFY_PROPERTY("recording keeps the weakest level at most the new one", (Ledger ledger, int level)) {
  Ledger updated = record(ledger, level);
  int least = weakest(updated, level);
  V_ENSURE(least <= level);
  int negative = first_negative(updated);
  V_ENSURE(negative <= 0);
}

V_VERIFY_PROPERTY("a fresh ledger records no levels", (int level)) {
  Ledger start = fresh();
  V_ENSURE(!has_levels(start));
  Ledger updated = record(start, level);
  V_ENSURE(has_levels(updated));
}

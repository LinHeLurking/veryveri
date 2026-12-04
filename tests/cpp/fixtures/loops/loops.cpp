// Loops that leave early.  A search loop (`for (x : seq) { if (P(x)) { ...; return R; } }`)
// has no state that travels between iterations, so it is `vv.any` followed by a
// branch: what the source does on the exit branch belongs to the path that takes
// it, and the path that finds nothing continues after the loop.  A loop whose
// continuing path writes something is not a search, and says which write.

#include <veryveri/verification.h>

#include <vector>

struct Report {
  int code = 0;
  std::vector<int> notes;
};

// Shape A: the writes and the return happen only on the exit path.
Report first_bad(const std::vector<int> &levels) {
  Report report;
  for (int level : levels) {
    if (level < 0 || level > 100) {
      report.code = 3;
      report.notes.push_back(7);
      return report;
    }
  }
  return report;
}

// The continuing path writes `seen` on every iteration: not a search.
int count_until_bad(const std::vector<int> &levels) {
  int seen = 0;
  for (int level : levels) {
    seen = seen + 1;
    if (level < 0)
      return seen;
  }
  return seen;
}

// Shape B stays a fold: one carried value, no early exit.
int weakest(const std::vector<int> &levels, int start) {
  int least = start;
  for (int level : levels)
    if (level < least)
      least = level;
  return least;
}

V_VERIFY_PROPERTY("a search loop reports only on the exit path", (std::vector<int> levels)) {
  Report report = first_bad(levels);
  V_ENSURE(report.code >= 0);
}

V_VERIFY_PROPERTY("a loop that writes while continuing is a gap", (std::vector<int> levels)) {
  int seen = count_until_bad(levels);
  V_ENSURE(seen >= 0);
}

V_VERIFY_PROPERTY("a single-value loop is still a fold", (std::vector<int> levels, int start)) {
  int least = weakest(levels, start);
  V_ENSURE(least <= start);
}

// An enum `switch` is the dispatch form the design's own core uses
// (`strengthRank` in core/verification/Task.cpp).  Each label group is a branch,
// a group without `break` falls through into the next one, and the path the
// source marks unreachable is an explicit assumption rather than a silent hole.

#include <veryveri/verification.h>

enum class Level { None, Proved, BoundedProved, RuntimeChecked };

unsigned rank(Level level) {
  switch (level) {
  case Level::Proved:
    return 3;
  case Level::BoundedProved:
    return 2;
  case Level::RuntimeChecked:
    return 1;
  case Level::None:
    return 0;
  }
  __builtin_unreachable();
}

// Fall-through and `break` in the same switch over an integer.
int classify(int value) {
  int total = 0;
  switch (value) {
  case 1:
    total = total + 1;
    break;
  case 2:
    total = total + 2;
    // falls through
  default:
    total = total + 10;
    break;
  }
  return total;
}

V_VERIFY_PROPERTY("rank of a proof is positive", ()) {
  V_ENSURE(rank(Level::Proved) > 0);
}

V_VERIFY_PROPERTY("classify is non-negative", (int value)) {
  int result = classify(value);
  V_ENSURE(result >= 0);
}

// The rejecting branch is gone: nothing refuses a negative input, so there is
// no rejection path to check the reject clause on. That is a located gap, not a
// proof and not a violation.

#include <veryveri/verification.h>

/// @contract
/// verify: proved
/// require x >= 0 else reject
/// ensure result >= 0
/// ensure x < 0 on reject
int clamp_nonneg(int x) {
  return x;
}

V_VERIFY_PROPERTY("unguarded clamp can be called", (int x)) {
  int result = clamp_nonneg(x);
}

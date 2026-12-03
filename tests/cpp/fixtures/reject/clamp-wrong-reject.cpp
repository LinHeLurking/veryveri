// The reject clause is wrong: x == 0 is accepted, so a rejection does not imply
// x > 0. The Lean backend must find a witness instead of proving it.

#include <veryveri/verification.h>

/// @contract
/// verify: proved
/// require x >= 0 else reject
/// ensure result >= 0
/// ensure x > 0 on reject
int clamp_nonneg(int x) {
  if (!(x >= 0))
    return -1;
  return x;
}

V_VERIFY_PROPERTY("wrong reject clause can be called", (int x)) {
  int result = clamp_nonneg(x);
}

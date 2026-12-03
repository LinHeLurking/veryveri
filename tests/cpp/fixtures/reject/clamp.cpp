// Rejection path from C++: `require x >= 0 else reject` gives the callee an
// independent obligation. A negative input must not return normally, and the
// source refuses it by returning the rejection value -1.
//
// Two clauses, one per exit: the normal-return clause is checked on the path
// where the guard holds, the reject clause on the path where it does not.

#include <veryveri/verification.h>

/// @contract
/// verify: proved
/// require x >= 0 else reject
/// ensure result >= 0
/// ensure x < 0 on reject
int clamp_nonneg(int x) {
  if (!(x >= 0))
    return -1;
  return x;
}

V_VERIFY_PROPERTY("clamp_nonneg can be called", (int x)) {
  int result = clamp_nonneg(x);
}

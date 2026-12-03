// `assert` is a guard in a build with assertions enabled; with `-DNDEBUG` the
// macro expands to nothing, and the frontend must record the hole instead of
// inventing protection.

#include <veryveri/verification.h>

#include <cassert>

/// @contract
/// verify: runtime_checked
/// require amount >= 0
/// ensure result >= 0
int asserted(int amount) {
  assert(amount >= 0);
  int result = amount;
  assert(result >= 0);
  return result;
}

V_VERIFY_PROPERTY("assert guarded reaches the result of asserted", (int amount)) {
  int result = asserted(amount);
  V_ENSURE(result >= 0);
}

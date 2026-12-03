// The check runs but only records the bad value and carries on, so it refuses
// nothing.  The guard is emitted with `failure = "log"` and the analysis must
// refuse to credit it.

#include <veryveri/verification.h>

void note(int value);

/// @contract
/// verify: runtime_checked
/// require amount >= 0
/// ensure result >= 0
int noted(int amount) {
  if (amount < 0)
    note(amount);
  int result = amount;
  if (result < 0)
    note(result);
  return result;
}

V_VERIFY_PROPERTY("logging only reaches the result of noted", (int amount)) {
  int result = noted(amount);
  V_ENSURE(result >= 0);
}

// Entry and exit guards: `debit` refuses a bad argument before it computes
// anything and refuses a bad result immediately before returning it, so the
// driver can confirm both clauses from the source alone.

#include <veryveri/verification.h>

#include <stdexcept>

/// @contract
/// verify: runtime_checked
/// require amount >= 0
/// ensure result >= 0
int clamped(int amount) {
  if (amount < 0)
    throw std::invalid_argument("negative amount");
  int result = amount;
  if (result < 0)
    throw std::runtime_error("negative result");
  return result;
}

V_VERIFY_PROPERTY("clamped keeps the amount non-negative", (int amount)) {
  V_REQUIRE(amount >= 0);
  int result = clamped(amount);
  V_ENSURE(result >= 0);
}

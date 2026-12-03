// Arithmetic in a guarded function: the `balance + amount` needs its
// signed-overflow bound, and that bound is a premise of the operation, not a
// clause a caller must establish.  The guards are what earn `runtime_checked`.

#include <veryveri/verification.h>

#include <stdexcept>

/// @contract
/// verify: runtime_checked
/// require amount >= 0
/// ensure result >= 0
int credited(int balance, int amount) {
  if (amount < 0)
    throw std::invalid_argument("negative amount");
  int result = balance + amount;
  if (result < 0)
    throw std::runtime_error("result went negative");
  return result;
}

V_VERIFY_PROPERTY("credited keeps the result non-negative", (int balance, int amount)) {
  V_REQUIRE(amount >= 0);
  int result = credited(balance, amount);
  V_ENSURE(result >= 0);
}

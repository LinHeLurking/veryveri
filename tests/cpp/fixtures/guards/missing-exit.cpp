// The entry check is there, the exit check is not: nothing protects the value
// the function hands back, and the report has to say so.

#include <veryveri/verification.h>

#include <stdexcept>

/// @contract
/// verify: runtime_checked
/// require amount >= 0
/// ensure result >= 0
int unchecked_result(int amount) {
  if (amount < 0)
    throw std::invalid_argument("negative amount");
  int result = amount;
  return result;
}

V_VERIFY_PROPERTY("missing exit reaches the result of unchecked_result", (int amount)) {
  int result = unchecked_result(amount);
  V_ENSURE(result >= 0);
}

// Comment contracts: the C++ spelling of the `@contract` block the design uses
// (DESIGN §4.3, examples/functions/*.py).
//
// `verify:` and `max_downgrade:` become the function's `vv.target` and
// `vv.max_downgrade` attributes, and every `require`/`ensure` line becomes an
// operation at the clause's own location: a comment is data, never a check.

#include <veryveri/verification.h>

/// @contract
/// verify: proved
/// max_downgrade: 0
/// require amount >= 0
/// ensure result >= 0
long credit(long amount) { return amount + 1; }

/// @contract
/// verify: runtime_checked
/// require amount > 0 else reject
/// ensure result == amount + 1
long credit_guarded(long amount) {
  if (amount <= 0)
    return 0;
  return amount + 1;
}

V_VERIFY_PROPERTY("credit is non-negative", (long amount)) {
  V_REQUIRE(amount >= 0);
  long result = credit(amount);
  V_ENSURE(result >= 0);
}

V_VERIFY_PROPERTY("guarded credit never returns a negative amount", (long amount)) {
  long result = credit_guarded(amount);
  V_ENSURE(result >= 0);
}

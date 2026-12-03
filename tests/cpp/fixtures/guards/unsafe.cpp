// A trusted declaration: the developer vouches for the contract instead of the
// tool checking it (DESIGN §6.6).  The clauses are wrapped in `vv.trust_scope`,
// the level is `unsafe_proved`, and the first declaration is unaudited.
//
// The guarded function in the same file keeps its own evidence: one function's
// trust boundary does not travel to another.

#include <veryveri/verification.h>

#include <stdexcept>

/// @contract
/// verify: unsafe_proved
/// Legacy pricing depends on a rounding rule we audited by hand, not in code.
/// audit: pending
/// require amount >= 0
/// ensure result >= 0
int legacy_quote(int amount) {
  int result = amount;
  if (result < 0)
    result = 0;
  return result;
}

/// @contract
/// verify: unsafe_proved
/// The rounding rule was reviewed on 2024-05-03; the audit is bound to this text.
/// audit: approved sha256:6f1c2a
/// require amount >= 0
/// ensure result >= 0
int audited_quote(int amount) {
  int result = amount;
  if (result < 0)
    result = 0;
  return result;
}

/// @contract
/// verify: runtime_checked
/// require amount >= 0
/// ensure result >= 0
int guarded_quote(int amount) {
  if (amount < 0)
    throw std::invalid_argument("negative amount");
  int result = amount;
  if (result < 0)
    throw std::runtime_error("negative result");
  return result;
}

V_VERIFY_PROPERTY("audited pricing keeps the amount non-negative", (int amount)) {
  int audited = audited_quote(amount);
  V_ENSURE(audited >= 0);
}

V_VERIFY_PROPERTY("pricing keeps the amount non-negative", (int amount)) {
  int legacy = legacy_quote(amount);
  V_ENSURE(legacy >= 0);
  int guarded = guarded_quote(amount);
  V_ENSURE(guarded >= 0);
}

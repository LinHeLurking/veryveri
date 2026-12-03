// The verification file: it includes only the header and names a symbol whose
// definition is in another translation unit.
#include "ledger.h"

#include <veryveri/verification.h>

V_VERIFY_PROPERTY("withdraw debits the ledger", (Ledger account, long amount)) {
  V_REQUIRE(amount >= 0);
  Ledger result = withdraw_ledger(account, amount);
  V_ENSURE(result.balance == account.balance - amount);
  V_ENSURE(result.active == account.active);
}

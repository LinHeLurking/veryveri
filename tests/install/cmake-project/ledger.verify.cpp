// The property a downstream project writes: an active account is debited by
// exactly the requested amount and stays active.

#include "ledger.h"

#include <veryveri/verification.h>

V_VERIFY_PROPERTY("withdraw debits an active account", (Account account, int amount)) {
  V_REQUIRE(account.active);
  Account result = withdraw(account, amount);
  V_ENSURE(result.balance == account.balance - amount);
  V_ENSURE(result.active);
}

int main(int argc, char **argv) { return veryveri::run(argc, argv); }

#include "ledger.h"

Account withdraw(Account account, int amount) {
  if (!account.active)
    return account;
  Account updated;
  updated.balance = account.balance - amount;
  updated.active = account.active;
  return updated;
}

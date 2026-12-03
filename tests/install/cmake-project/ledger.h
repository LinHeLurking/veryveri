#ifndef LEDGER_H
#define LEDGER_H

struct Account {
  int balance;
  bool active;
};

// Debits `amount` from an active account.  Returns the updated account; an
// inactive account is returned unchanged.
Account withdraw(Account account, int amount);

#endif

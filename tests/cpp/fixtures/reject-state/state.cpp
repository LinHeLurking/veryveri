// The state at refusal (DESIGN §12, the last acceptance row).  A function that
// refuses must leave the account as it found it, and the clause says so with
// `old(...)`: the entry-time balance, captured before the body can change it.
//
// The rejection clause is observed at the refusing guard, so what it compares
// is the state *after* the code that ran before the refusal.  Debit first and
// refuse second, and the clause is false; check first and debit after, and it
// holds.  A mutable reference is not a snapshot: it gives the core nothing to
// compare an entry value against, so it earns no evidence.

#include <veryveri/verification.h>

struct Account {
  int balance;
  bool active;
};

/// @contract
/// verify: proved
/// require account.active else reject
/// ensure result == 0
/// ensure account.balance == old(account.balance) on reject
int close_bad(Account account) {
  account.balance -= 1;
  if (!account.active)
    return -1;
  return 0;
}

/// @contract
/// verify: proved
/// require account.active else reject
/// ensure result == 0
/// ensure account.balance == old(account.balance) on reject
int close_good(Account account) {
  if (!account.active)
    return -1;
  account.balance -= 1;
  return 0;
}

/// @contract
/// verify: proved
/// require account.active else reject
/// ensure result == 0
/// ensure account.balance == old(account.balance) on reject
int close_by_reference(Account &account) {
  account.balance -= 1;
  if (!account.active)
    return -1;
  return 0;
}

V_VERIFY_PROPERTY("debiting before refusing", (Account account)) {
  int result = close_bad(account);
}

V_VERIFY_PROPERTY("checking before debiting", (Account account)) {
  int result = close_good(account);
}

V_VERIFY_PROPERTY("refusing through a reference", (Account account)) {
  int result = close_by_reference(account);
}

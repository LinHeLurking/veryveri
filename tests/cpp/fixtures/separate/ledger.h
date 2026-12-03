// The production header a project's verification file includes: the property
// sees the declaration, the body lives in ledger.cpp.
#ifndef VERYVERI_TEST_LEDGER_H
#define VERYVERI_TEST_LEDGER_H

struct Ledger {
  long balance;
  bool active;
};

Ledger withdraw_ledger(Ledger account, long amount);

#endif

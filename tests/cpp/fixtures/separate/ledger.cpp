// Production code in its own translation unit, listed in compile_commands.json.
// The frontend must find this definition when it lowers the property in
// ledger.verify.cpp, and lower it into the same module.
#include "ledger.h"

Ledger withdraw_ledger(Ledger account, long amount) {
  Ledger updated;
  updated.balance = account.balance - amount;
  updated.active = account.active;
  return updated;
}

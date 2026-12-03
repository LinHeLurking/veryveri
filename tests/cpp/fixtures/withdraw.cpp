// Acceptance case (a): a withdraw property with two `ensure` clauses over an
// `Account` struct.  The production function mutates a *copy* of its argument,
// which is the value-semantics model the design selects for a non-escaping
// local (DESIGN §5.3): writing `result.balance` rebuilds the record instead of
// mutating the argument.

#include <veryveri/verification.h>

#include <string>

struct Account {
  long balance;
  std::string status;
};

Account withdraw(Account account, long amount) {
  Account result = account;
  result.balance = account.balance - amount;
  return result;
}

V_VERIFY_PROPERTY("withdraw debits the amount and keeps the status",
                  (Account account, long amount)) {
  V_REQUIRE(account.status == "active");
  V_REQUIRE(amount >= 0);
  V_REQUIRE(amount <= account.balance);
  const long before = V_SNAPSHOT(account.balance);
  Account result = withdraw(account, amount);
  V_ENSURE(result.balance == before - amount);
  V_ENSURE(result.status == account.status);
}

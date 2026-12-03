"""A property over the production module."""

from ledger import withdraw
from veryveri import v


@v.property("withdraw debits exactly the amount")
def withdraw_spec(balance: int, amount: int):
    v.require(0 <= amount <= balance)
    result = withdraw(balance, amount)
    v.ensure(result == balance - amount)

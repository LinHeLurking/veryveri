from ledger import Account, withdraw
from veryveri import v


@v.property("withdraw preserves account status and debits the amount")
def withdraw_spec(account: Account, amount: int):
    v.require(account.status == "active")
    v.require(0 <= amount <= account.balance)
    result = withdraw(account, amount)
    v.ensure(result.balance == account.balance - amount)
    v.ensure(result.status == account.status)

from dataclasses import dataclass, replace
from typing import Literal


@dataclass(frozen=True)
class Account:
    balance: int
    status: Literal["active", "closed"]


def withdraw(account: Account, amount: int) -> Account:
    return replace(account, balance=account.balance - amount)

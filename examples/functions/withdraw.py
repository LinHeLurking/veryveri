from dataclasses import dataclass, replace
from typing import Literal


@dataclass(frozen=True)
class Account:
    balance: int
    status: Literal['active', 'closed']


def withdraw(account: Account, amount: int) -> Account:
    """
    @contract
    verify: bounded_proved
    bounds: account.balance=0..4, amount=0..4
    require account.status == 'active'
    require 0 <= amount <= account.balance
    ensure result.balance == account.balance - amount
    ensure result.status == account.status
    """
    return replace(account, balance=account.balance - amount)


def positive(n: int) -> int:
    """
    @contract
    verify: bounded_proved
    ensure result > 0
    """
    if n > 0:
        return n
    return 1

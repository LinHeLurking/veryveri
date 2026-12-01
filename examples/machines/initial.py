"""
@module InitialLedger
state balance = s.balance
init balance = -1
operations: reset
invariant NonNegative: balance >= 0
"""
from dataclasses import dataclass


@dataclass
class Account:
    balance: int


def reset(s: Account) -> None:
    s.balance = 0

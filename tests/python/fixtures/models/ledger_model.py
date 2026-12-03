"""The ledger model from DESIGN §7.2: one unit moves between two accounts."""

from dataclasses import dataclass


@dataclass
class Balances:
    debit: int
    credit: int


def transfer(s: Balances) -> None:
    if s.debit > 0:
        s.debit = s.debit - 1
        s.credit = s.credit + 1


def read_balance(s: Balances) -> int:
    return s.debit

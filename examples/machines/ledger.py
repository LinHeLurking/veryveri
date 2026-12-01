"""
@module Ledger
state open = s.open
init open = True
operations: close, withdraw
atomic: close, withdraw
invariant OnlyOpenWithdrawals on withdraw[return]: old(open)
"""
from dataclasses import dataclass


@dataclass
class LedgerState:
    open: bool


def close(s: LedgerState) -> None:
    s.open = False


def withdraw(s: LedgerState) -> None:
    """
    @contract
    require s.open
    """
    return

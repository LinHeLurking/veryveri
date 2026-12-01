from dataclasses import dataclass


@dataclass
class Account:
    open: bool


def withdraw(s: Account) -> int:
    """
    @contract
    require s.open
    """
    return 1


def close_then_withdraw(s: Account) -> int:
    s.open = False
    return withdraw(s)

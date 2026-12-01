from dataclasses import dataclass


def quotient(n: int, divisor: int) -> int:
    """
    @contract
    verify: runtime_checked
    ensure result >= 0
    """
    result = n // divisor
    assert result >= 0
    return result


def guarded(x: int) -> int:
    assert x >= 0
    return x


def consumer(x: int) -> int:
    """
    @contract
    verify: proved
    ensure result >= 0
    """
    return guarded(x)


@dataclass
class MutableAccount:
    balance: int
    closed: bool


def debit(account: MutableAccount, amount: int) -> int:
    """
    @contract
    verify: proved
    require not account.closed else reject
    ensure account.balance == old(account.balance) on reject
    """
    if account.closed:
        account.balance = account.balance - amount
        raise ValueError('closed')
    return account.balance


def bad_snapshot(account: MutableAccount, amount: int) -> int:
    """
    @contract
    verify: runtime_checked
    ensure account.balance == old(account.balance)
    """
    before = account
    account.balance = account.balance - amount
    assert account.balance == before.balance
    return account.balance

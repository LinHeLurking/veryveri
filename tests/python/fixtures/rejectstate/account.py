"""Rejection must leave the state alone: mutate-then-refuse vs refuse-then-mutate."""

from dataclasses import dataclass


@dataclass
class Account:
    balance: int
    active: bool


def close_bad(account: Account) -> Account:
    """
    @contract

    require account.active else reject
    ensure result.balance == account.balance
    ensure account.balance == old(account.balance) on reject
    """
    account.balance -= 1
    if not account.active:
        return None
    return account


def close_good(account: Account) -> Account:
    """
    @contract

    require account.active else reject
    ensure result.balance == account.balance
    ensure account.balance == old(account.balance) on reject
    """
    if not account.active:
        return None
    account.balance -= 1
    return account


def close_unverifiable(account: Account) -> Account:
    """
    @contract

    require account.active else reject
    ensure account.balance == old(later.balance) on reject
    """
    if not account.active:
        return None
    return account

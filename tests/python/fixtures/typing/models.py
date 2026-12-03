from dataclasses import dataclass
from typing import TypedDict


@dataclass(frozen=True)
class Account:
    balance: int
    owner: str


class Row(TypedDict):
    id: str


@dataclass
class Nested:
    account: Account
    tags: list[str]

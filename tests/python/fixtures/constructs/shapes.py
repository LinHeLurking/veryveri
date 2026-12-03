"""Production module that exercises every construct of the supported slice."""

from dataclasses import dataclass
from typing import TypedDict


@dataclass(frozen=True)
class Point:
    x: int
    y: int


class Row(TypedDict):
    id: str
    amount: int


def arithmetic(a: int, b: int) -> int:
    return a // b + a % b + a * 2 - 3


def compare(amount: int, balance: int) -> bool:
    return 0 <= amount <= balance


def combine(flag: bool, amount: int) -> bool:
    return flag and amount > 0 or amount == 0


def choose(flag: bool, a: int, b: int) -> int:
    return a if flag else b


def count(rows: list[Row]) -> int:
    return len(rows)


def first_id(rows: list[Row]) -> str:
    return rows[0]["id"]


def lookup(table: dict[str, int], name: str) -> int:
    return table[name]


def field_of(point: Point) -> int:
    return point.x


def all_positive(rows: list[Row]) -> bool:
    return all(row["amount"] > 0 for row in rows)


def adjacent_distinct(rows: list[Row]) -> bool:
    return all(rows[i]["id"] != rows[i + 1]["id"] for i in range(len(rows) - 1))


def squared(value: int) -> int:
    return pow(value, 2)

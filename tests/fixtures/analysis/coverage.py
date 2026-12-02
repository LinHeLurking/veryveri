from dataclasses import dataclass
from typing import Sequence


@dataclass
class Row:
    text: str | None


def hasText(row: Row) -> bool:
    """
    @contract
    ensure result == (row.text is not None and row.text != '')
    """
    return bool(row.text)


def isText(row: Row) -> bool:
    """
    @contract
    ensure result == (row.text is not None)
    """
    return isinstance(row.text, str)


def empty(xs: Sequence[str] = ()) -> bool:
    """
    @contract
    ensure result == (len(xs) == 0)
    """
    return len(xs) == 0


def omitted() -> bool:
    """
    @contract
    ensure result == True
    """
    return empty()


def supplied() -> bool:
    """
    @contract
    ensure result == False
    """
    return empty(['x'])


def keys() -> int:
    """
    @contract
    ensure result == 2
    """
    data = {'a': 0, 'b': 1}
    return len(data.keys())


@dataclass
class Named:
    text: str


def closure(row: Named, suffix: str) -> str:
    """
    @contract
    ensure result == row.text + suffix
    """
    def read(arg: Named) -> str:
        return arg.text + suffix
    return read(row)


def wrote(row: Named) -> str:
    """
    @contract
    ensure result == old(row.text)
    """
    def write(arg: Named):
        alias = arg
        alias.text = 'changed'
    write(row)
    return row.text


def forward(xs: Sequence[str]) -> bool:
    """
    @contract
    ensure result == (len(xs) == 0)
    """
    return empty(xs)


def emptyTruth() -> bool:
    """
    @contract
    ensure result == False
    """
    return bool([])


def shared(xs: list[str] = []) -> bool:
    """
    @contract
    ensure result == (len(xs) == 0)
    """
    return len(xs) == 0


def mutableDefault() -> bool:
    """
    @contract
    ensure result == True
    """
    return shared()


@dataclass
class Payload:
    data: dict[str, int]


def oneKey(row: Payload) -> bool:
    """
    @contract
    ensure result == False
    """
    return len(row.data.keys()) == 1

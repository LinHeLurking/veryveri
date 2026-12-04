# Early-exit searches: loops that leave on a condition and carry no state.
from dataclasses import dataclass


@dataclass
class Scope:
    status: str
    digest: str


@dataclass
class Gate:
    scopes: list[Scope]
    strict: bool


def violation_code(i: Gate) -> int:
    for s in i.scopes:
        if s.status != 'approved' or s.digest == '':
            return 3
    return 0


def exit_with_write(xs: list[int], limit: int) -> int:
    for x in xs:
        if x > limit:
            code = 7
            return code
    return 0


def continuing_write(xs: list[int]) -> int:
    seen = 0
    for x in xs:
        seen = seen + 1
        if x < 0:
            return -1
    return seen


def with_else(xs: list[int]) -> int:
    for x in xs:
        if x < 0:
            return -1
    else:
        pass
    return 0


def exit_reads_binder(xs: list[int]) -> int:
    for x in xs:
        if x < 0:
            return x
    return 0


def has_negative(xs: list[int]) -> bool:
    return any(x < 0 for x in xs)

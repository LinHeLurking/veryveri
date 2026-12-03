"""Production helpers whose lists and loops lower to sequence ops."""


def weakest(levels: list[int], own: int) -> int:
    effective = own
    for dependency in levels:
        if dependency < effective:
            effective = dependency
    return effective


def total(values: list[int]) -> int:
    result = 0
    for value in values:
        result += value
    return result


def sum_range(n: int) -> int:
    acc = 0
    for i in range(0, n):
        acc = acc + i
    return acc


def literals(a: int, b: int) -> list[int]:
    pair = [a, b]
    return pair


def empty_literal() -> list[int]:
    return []


def local_append(a: int, b: int) -> int:
    xs: list[int] = []
    xs.append(a)
    xs.append(b)
    return len(xs)


def append_param(xs: list[int], x: int) -> int:
    xs.append(x)
    return len(xs)


def early_exit(xs: list[int]) -> int:
    acc = 0
    for x in xs:
        if x < 0:
            return -1
        acc += x
    return acc


def two_carried(xs: list[int]) -> int:
    acc = 0
    count = 0
    for x in xs:
        acc += x
        count += 1
    return acc + count


def untyped_empty() -> int:
    xs = []
    return len(xs)


def mixed(a: int, s: str) -> int:
    xs = [a, s]
    return len(xs)

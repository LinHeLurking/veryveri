"""Boolean conditions whose regions must not be swapped."""


def either(a: int, b: int) -> int:
    if a > 0 or b > 0:
        return 1
    return 0


def either_expr(a: int, b: int) -> int:
    return 1 if a > 0 or b > 0 else 0


def all_three(a: int, b: int, c: int) -> int:
    if a > 0 and b > 0 and c > 0:
        return 1
    return 0


def neither(a: int, b: int) -> int:
    if not (a > 0 or b > 0):
        return 1
    return 0


def either3(a: int, b: int, c: int) -> int:
    if a > 0 or b > 0 or c > 0:
        return 1
    return 0

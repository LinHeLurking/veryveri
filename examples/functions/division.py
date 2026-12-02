from dataclasses import dataclass


@dataclass(frozen=True)
class Division:
    quotient: int
    remainder: int


def divide(n: int, d: int) -> Division:
    """@contract
    require d != 0 else reject
    ensure n == d * result.quotient + result.remainder
    ensure (-result.remainder if result.remainder < 0 else result.remainder) < (-d if d < 0 else d)
    ensure result.remainder == 0 or (result.remainder < 0) == (d < 0)
    """
    return Division(n // d, n % d)

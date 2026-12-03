"""Functions with rejection contracts: refusing is a path with its own clauses."""


def accepts(x: int) -> int:
    """
    @contract

    require x >= 0 else reject
    ensure result >= 0
    ensure x < 0 on reject
    """
    if x < 0:
        return None
    return x


def wrong_reject(x: int) -> int:
    """
    @contract

    require x >= 0 else reject
    ensure result >= 0
    ensure x > 0 on reject
    """
    if x < 0:
        return None
    return x


def never_rejects(x: int) -> int:
    """
    @contract

    require x >= 0 else reject
    ensure result >= 0
    ensure x < 0 on reject
    """
    return x

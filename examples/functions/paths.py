def impossible(x: int) -> int:
    """
    @contract
    verify: proved
    require x > 0
    require x < 0
    ensure result == x
    """
    return x


def never_returns(x: int) -> int:
    """
    @contract
    verify: proved
    require x >= 0
    ensure result >= 0
    """
    raise ValueError('unavailable')


def classified(x: int) -> int:
    """
    @contract
    verify: proved
    ensure result > 0
    """
    if x == 1:
        return 2
    if x == 2:
        return -1
    if x == 3:
        return 0
    return external(x)

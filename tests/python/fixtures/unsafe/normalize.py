"""Production code with trusted declarations at its boundary."""


def normalized(value: int) -> int:
    return value if value >= 0 else -value


def legacy(value: int) -> int:
    total = 0
    for entry in range(value):
        total = total + entry
    return total


def audited(value: int) -> int:
    """
    @contract
    verify: unsafe_proved
    reason: reviewed with the platform team

    require value >= 0
    ensure result >= 0
    """
    if value < 0:
        raise ValueError("negative")
    return value


def bounded_helper(value: int) -> int:
    """
    @contract
    verify: unsafe_bounded_proved
    reason: only checked on the documented small domain

    ensure result >= 0
    """
    return value

"""A guard whose failure is caught and answered with a violating value."""


def clamp_positive(x: int) -> int:
    """
    @contract

    ensure result >= 0
    """
    try:
        assert x >= 0
        result = x
    except AssertionError:
        return -1
    return result

"""Production helpers for branch-lowered properties."""


def classify(x: int) -> int:
    return 1 if x > 0 else -1


def classify_wrong(x: int) -> int:
    """Returns the wrong sign: -1 for positives, 1 for negatives."""
    return -1 if x > 0 else 1


def classify_zero(x: int) -> int:
    """Used by the `else` of an `if/elif/else` chain."""
    return 1 if x >= 0 else -1


def positive_step(x: int) -> int:
    return x + 1


def negative_step(x: int) -> int:
    return x - 1


def dispatch(x: int) -> int:
    if x > 0:
        positive_step(x)
    else:
        negative_step(x)
    return 0

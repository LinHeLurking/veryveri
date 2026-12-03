"""Functions whose contracts earn `runtime_checked` from their guards."""

import logging


def quoted(cost: int, rate: int) -> int:
    """
    @contract
    verify: runtime_checked

    require cost >= 0
    require rate >= 0
    ensure result >= 0
    """
    if cost < 0 or rate < 0:
        raise ValueError("requires failed")

    result = cost * rate // 100
    if result < 0:
        raise RuntimeError("ensure failed")
    return result


def missing_entry(cost: int) -> int:
    """
    @contract
    verify: runtime_checked

    require cost >= 0
    ensure result >= 0
    """
    result = cost + 1
    if result < 0:
        raise RuntimeError("ensure failed")
    return result


def logged(value: int) -> int:
    """
    @contract
    verify: runtime_checked

    ensure result >= 0
    """
    result = value
    if result < 0:
        logging.warning("negative result")
    return result


def asserted(cost: int) -> int:
    """
    @contract
    verify: runtime_checked

    require cost >= 0
    ensure result >= 0
    """
    assert cost >= 0
    result = cost + 1
    assert result >= 0
    return result


# @contract
# verify: runtime_checked
#
# require cost >= 0
# ensure result >= 0
def commented(cost: int) -> int:
    if cost < 0:
        raise ValueError("requires failed")
    result = cost
    if result < 0:
        raise RuntimeError("ensure failed")
    return result


def swallowed(value: int) -> int:
    """
    @contract
    verify: runtime_checked

    ensure result >= 0
    """
    try:
        result = value
        if result < 0:
            raise ValueError("negative")
    except ValueError:
        result = value
    return result

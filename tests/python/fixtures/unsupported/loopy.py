"""Production module with constructs outside the first-version slice."""


def sum_loop(values: list[int]) -> int:
    total = 0
    for value in values:
        total = total + value
    return total


def sign(value: int) -> str:
    if value > 0:
        return "positive"
    return "negative"


def labels(values: list[int]) -> list[str]:
    return [str(value) for value in values]

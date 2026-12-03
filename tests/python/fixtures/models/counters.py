"""A model with a loop in the operation body: outside the modelled subset."""

from dataclasses import dataclass


@dataclass
class Counter:
    value: int
    limit: int


def bump(s: Counter) -> None:
    for _ in range(3):
        s.value = s.value + 1

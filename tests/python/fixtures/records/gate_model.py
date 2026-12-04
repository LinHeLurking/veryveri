"""The gate decision, mirroring the C++ bootstrap's record-parameter shape."""

from dataclasses import dataclass


@dataclass
class GateInput:
    target: int = 2
    own: int = 0
    max_downgrade: int = 1
    counterexample: bool = False
    tool_error: bool = False


def gate(i: GateInput) -> int:
    if i.counterexample:
        return 3
    if i.tool_error:
        return 2
    return 0

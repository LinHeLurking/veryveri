"""The request model without the `done` update: the goal must fail."""

from dataclasses import dataclass


@dataclass
class RequestState:
    accepted: bool
    queued: bool
    done: bool


def accept(s: RequestState) -> None:
    if not s.accepted:
        s.accepted = True
        s.queued = True


def finish(s: RequestState) -> None:
    # The delivered implementation forgets to set `done`.
    s.queued = False

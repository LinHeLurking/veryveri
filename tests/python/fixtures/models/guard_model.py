"""Operations that carry their enabledness as a guard in the body."""

from dataclasses import dataclass

from veryveri import v


@dataclass
class RequestState:
    accepted: bool
    queued: bool
    done: bool


def accept(s: RequestState) -> None:
    if not s.accepted:
        s.accepted = True
        s.queued = True


def finish_guard(s: RequestState) -> None:
    if not s.queued:
        return
    s.done = True
    s.queued = False


def finish_ask(s: RequestState) -> None:
    v.ask(s.queued)
    s.done = True
    s.queued = False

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
    s.done = True
    s.queued = False

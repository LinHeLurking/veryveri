"""
@module Request
state accepted = s.accepted
state ready = s.queued
state done = s.done
init accepted = False
init ready = False
init done = False
operations: accept, finish
atomic: accept, finish
task finish when ready
temporal Completes: accepted leads_to done
"""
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

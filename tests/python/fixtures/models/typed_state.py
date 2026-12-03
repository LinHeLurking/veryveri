from dataclasses import dataclass


@dataclass
class Job:
    attempts: int
    note: float


def retry(s: Job) -> None:
    s.attempts = s.attempts + 1

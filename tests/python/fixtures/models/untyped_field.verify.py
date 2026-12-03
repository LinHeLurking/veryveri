from veryveri import v
from typed_state import Job, retry

with v.model(initial=Job(attempts=0, note=0.0)):
    v.operation(retry)
    v.invariant(lambda s: s.attempts >= 0)

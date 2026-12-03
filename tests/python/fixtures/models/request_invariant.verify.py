from veryveri import v
from request import RequestState, accept, finish

with v.model(initial=RequestState(accepted=False, queued=False, done=False)):
    v.operation(accept)
    v.operation(finish, enabled=lambda s: s.queued)
    v.invariant(lambda s: s.done <= s.accepted)
    v.temporal("AcceptedCompletes", lambda s: s.accepted, lambda s: s.done)

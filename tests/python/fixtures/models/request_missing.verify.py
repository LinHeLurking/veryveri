from veryveri import v
from request_missing import RequestState, accept, finish

with v.model(initial=RequestState(accepted=False, queued=False, done=False)):
    accept_op = v.operation(accept, atomic=True)
    finish_op = v.operation(finish, enabled=lambda s: s.queued, atomic=True)
    v.weak_fair(finish_op)
    v.leads_to(lambda s: s.accepted, lambda s: s.done)

from veryveri import v
from guard_model import RequestState, accept, finish_ask, finish_guard

with v.model(initial=RequestState(accepted=False, queued=False, done=False)):
    v.operation(accept)
    v.operation(finish_guard)
    v.operation(finish_ask)
    v.leads_to(lambda s: s.accepted, lambda s: s.done)

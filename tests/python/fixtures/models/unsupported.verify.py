from veryveri import v
from counters import Counter, bump

with v.model(initial=Counter(value=0, limit=8)):
    v.operation(bump)
    v.invariant(lambda s: s.value <= s.limit)

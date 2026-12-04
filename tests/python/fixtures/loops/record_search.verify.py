from loops import Gate, violation_code
from veryveri import v


@v.property('no scopes means no violation')
def gate_spec(i: Gate):
    v.require(len(i.scopes) == 0)
    v.ensure(violation_code(i) == 0)

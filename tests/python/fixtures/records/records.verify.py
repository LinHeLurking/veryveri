from gate_model import GateInput, gate
from veryveri import v


@v.property("a counterexample is always a violation")
def counterexample_wins(i: GateInput):
    v.require(i.counterexample)
    v.ensure(gate(i) == 3)


@v.property("a tool error is reported as its own outcome")
def tool_error_spec(i: GateInput):
    v.require(i.tool_error)
    v.require(i.counterexample == False)  # noqa: E712 - the IR has no truthiness
    v.ensure(gate(i) == 2)


@v.property("a call that relies on field defaults is a gap")
def defaults_spec():
    v.ensure(gate(GateInput()) == 0)

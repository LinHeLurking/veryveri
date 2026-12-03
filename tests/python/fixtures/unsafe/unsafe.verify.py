from normalize import audited, bounded_helper, legacy, normalized
from veryveri import v


@v.unsafe_property("normalize keeps the sign of the input")
def unsafe_spec(value: int):
    result = normalized(value)
    v.ensure(result >= value)
    v.ensure(result >= 0)


@v.property("ordinary property stays ordinary")
def ordinary_spec(value: int):
    result = normalized(value)
    v.ensure(result >= 0)


@v.unsafe_property("the legacy loop is trusted", reason="legacy code reviewed")
def unsafe_with_gap(value: int):
    result = legacy(value)
    v.ensure(result in (0, 1))


@v.property("calls the trusted helper")
def audited_spec(value: int):
    audited(value)


@v.property("calls the bounded trusted helper")
def bounded_spec(value: int):
    bounded_helper(value)

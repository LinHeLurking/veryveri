from increments import inc
from veryveri import v


@v.property("two observations of the same result")
def two_spec(value: int):
    result = inc(value)
    v.ensure(result == value + 1)
    v.ensure(result > value); v.ensure(result >= value)

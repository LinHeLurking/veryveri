from batch import inc
from veryveri import v


@v.property('increment increases a nonnegative integer')
def increment_spec(value: int):
    v.require(value >= 0)
    before = v.snapshot(value)
    result = inc(value)
    v.ensure(result == before + 1)
    v.ensure(result > 0)

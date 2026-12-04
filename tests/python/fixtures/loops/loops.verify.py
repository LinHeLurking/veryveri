from loops import continuing_write, exit_reads_binder, exit_with_write, has_negative, with_else
from veryveri import v


@v.property('a search loop with an exit write lowers to vv.any')
def exit_write_spec(xs: list[int], limit: int):
    v.ensure(exit_with_write(xs, limit) >= 0)


@v.property('the generator form lowers to vv.any')
def generator_spec(xs: list[int]):
    v.ensure(has_negative(xs) == any(x < 0 for x in xs))


@v.property('a loop whose continuing path writes is a gap')
def continuing_write_spec(xs: list[int]):
    v.ensure(continuing_write(xs) >= -1)


@v.property('a for/else loop is a gap')
def else_spec(xs: list[int]):
    v.ensure(with_else(xs) >= -1)


@v.property('an exit that reads the loop variable is a gap')
def binder_spec(xs: list[int]):
    v.ensure(exit_reads_binder(xs) >= 0)

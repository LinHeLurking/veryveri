from listops import (
    append_param,
    early_exit,
    empty_literal,
    literals,
    local_append,
    mixed,
    sum_range,
    total,
    two_carried,
    untyped_empty,
    weakest,
)
from veryveri import v


@v.property("sequence fixtures lower to sequence ops")
def seq_specs(levels: list[int], own: int, n: int, a: int, b: int, name: str):
    v.ensure(weakest(levels, own) <= own)
    total(levels)
    sum_range(n)
    literals(a, b)
    empty_literal()
    local_append(a, b)
    append_param(levels, a)
    early_exit(levels)
    two_carried(levels)
    untyped_empty()
    mixed(a, name)


@v.property("a fold over a list literal reaches proved")
def literal_fold_spec():
    v.ensure(weakest([7, 2], 5) == 2)


@v.property("append to a parameter is an aliasing gap")
def append_param_spec(xs: list[int], x: int):
    v.ensure(append_param(xs, x) >= 0)


@v.property("an early return leaves the loop")
def early_exit_spec(xs: list[int]):
    v.ensure(early_exit(xs) >= -1)


@v.property("two carried variables are not a fold")
def two_carried_spec(xs: list[int]):
    v.ensure(two_carried(xs) >= 0)

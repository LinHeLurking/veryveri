from bools import all_three, either, either3, either_expr, neither
from veryveri import v


@v.property("either is one exactly when an input is positive")
def either_spec():
    v.ensure(either(1, 1) == 1)
    v.ensure(either(1, 0) == 1)
    v.ensure(either(0, 1) == 1)
    v.ensure(either(0, 0) == 0)


@v.property("neither is one exactly when both are non-positive")
def neither_spec():
    v.ensure(neither(0, 0) == 1)
    v.ensure(neither(1, 0) == 0)


@v.property("all_three needs all three positive")
def all_three_spec():
    v.ensure(all_three(1, 1, 1) == 1)
    v.ensure(all_three(1, 1, 0) == 0)


@v.property("the expression form agrees")
def either_expr_spec():
    v.ensure(either_expr(1, 0) == 1)
    v.ensure(either_expr(0, 0) == 0)


@v.property("a three-way or short-circuits left to right")
def either3_spec():
    v.ensure(either3(1, 0, 0) == 1)
    v.ensure(either3(0, 0, 1) == 1)
    v.ensure(either3(0, 0, 0) == 0)

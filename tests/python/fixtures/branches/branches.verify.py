from math import floor

from sign import classify, classify_wrong, classify_zero, dispatch
from veryveri import v


@v.property("classify is sign-correct on each branch")
def classify_spec(x: int):
    v.require(x != 0)
    if x > 0:
        v.ensure(classify(x) == 1)
    else:
        v.ensure(classify(x) == -1)


@v.property("swapped classify fails with a witness")
def swapped_spec(x: int):
    v.require(x != 0)
    if x > 0:
        v.ensure(classify_wrong(x) == 1)
    else:
        v.ensure(classify_wrong(x) == -1)


@v.property("only the modelled branch is proved")
def partial_spec(x: int):
    v.require(x != 0)
    if x > 0:
        v.ensure(classify(x) == 1)
    else:
        v.ensure(floor(x) == -1)


@v.property("branch-assigned names do not leak")
def leak_spec(x: int):
    if x > 0:
        value = 1
    else:
        value = -1
    v.ensure(value >= 0)


@v.property("elif branches each get their own clause")
def elif_spec(x: int):
    if x > 0:
        v.ensure(classify(x) == 1)
    elif x < 0:
        v.ensure(classify(x) == -1)
    else:
        v.ensure(classify_zero(x) == 1)


@v.property("production branches contain their calls")
def dispatch_spec(x: int):
    result = dispatch(x)
    v.ensure(result == 0)

"""Native VeryVeri property and state-machine declarations."""
import copy
from contextlib import nullcontext
from types import SimpleNamespace


def property(name):
    """Leave the declared function available for static analysis and ordinary calls."""
    def declare(fn):
        return fn
    return declare


unsafe_property = property


def require(condition):
    if type(condition) is not bool:
        raise TypeError("v.require expects a boolean")
    if not condition:
        raise AssertionError("v.require failed")


def ensure(condition):
    if type(condition) is not bool:
        raise TypeError("v.ensure expects a boolean")
    if not condition:
        raise AssertionError("v.ensure failed")


def snapshot(value):
    return copy.deepcopy(value)


def model(*, initial):
    return nullcontext()


def operation(fn, *, atomic=False, enabled=None):
    return fn


def _declare(*args):
    pass


v = SimpleNamespace(property=property, unsafe_property=unsafe_property, require=require, ensure=ensure, snapshot=snapshot,
                    model=model, operation=operation, invariant=_declare,
                    leads_to=_declare, weak_fair=_declare)

"""Native VeryVeri test declarations and synchronous concrete checks."""
import copy
import inspect
import linecache
import sys
from contextlib import nullcontext
from types import SimpleNamespace

_registry = {}
_observations = None


class _Discarded(Exception):
    pass


class _AssertionFailed(AssertionError):
    pass


def property(name, *, examples=None, finite=None):
    def register(fn):
        if name in _registry:
            raise ValueError(f"Duplicate veryveri property {name}")
        _registry[name] = fn, {"examples": examples, "finite": finite}
        return fn
    return register


def require(condition):
    if type(condition) is not bool:
        raise TypeError("v.require expects a boolean")
    if not condition:
        raise _Discarded("precondition rejected this input")


def ensure(condition):
    if type(condition) is not bool:
        raise TypeError("v.ensure expects a boolean")
    if _observations is None:
        if not condition:
            raise _AssertionFailed("v.ensure failed")
        return
    frame = sys._getframe(1)
    # PEP 657 columns disambiguate multiple calls on the same source line.
    position = inspect.getframeinfo(frame, context=0).positions
    line = position.lineno or frame.f_lineno
    prefix = linecache.getline(frame.f_code.co_filename, line).encode('utf-8')[:position.col_offset or 0]
    column = len(prefix.decode('utf-8').encode('utf-16-le')) // 2 + 1
    _observations.append([frame.f_code.co_filename, line, column, condition])
    if not condition:
        raise _AssertionFailed("v.ensure failed")


def snapshot(value):
    return copy.deepcopy(value)


def model(*, initial):
    return nullcontext()


def operation(fn, *, atomic=False, enabled=None):
    return fn


def _declare(*args):
    pass


v = SimpleNamespace(property=property, require=require, ensure=ensure, snapshot=snapshot,
                    model=model, operation=operation, invariant=_declare,
                    leads_to=_declare, weak_fair=_declare)

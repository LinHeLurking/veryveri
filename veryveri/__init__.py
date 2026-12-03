"""The VeryVeri declaration surface used by verification files.

A ``*.verify.py`` file imports production code and declares what must hold:

    from ledger import Account, withdraw
    from veryveri import v

    @v.property("withdraw debits the amount")
    def withdraw_spec(account: Account, amount: int):
        v.require(0 <= amount <= account.balance)
        result = withdraw(account, amount)
        v.ensure(result.balance == account.balance - amount)

Verification itself is static: the pytest plugin reads these files as source
and never imports them, so nothing in this module is needed to run a check.
What this module provides is the ordinary Python meaning of the declarations,
for the cases where the same file is imported by another tool, by an editor or
by a plain test run.  Declarations therefore check what they can and raise when
a real guarantee is broken, instead of silently pretending a condition held.

Keeping the two meanings consistent matters: a declaration that quietly passes
at run time while the analysed property is `unknown` would make the file lie
about what was established.
"""

from __future__ import annotations

import contextvars
import copy
from contextlib import contextmanager
from dataclasses import dataclass, field
from types import ModuleType
from typing import Any, Callable, Iterator

__all__ = [
    "v",
    "property",
    "unsafe_property",
    "require",
    "ensure",
    "snapshot",
    "model",
    "operation",
    "invariant",
    "temporal",
]


def property(name: str) -> Callable[[Callable[..., Any]], Callable[..., Any]]:
    """Declares a property test.

    The decorated function keeps its ordinary meaning; its name and source
    location identify the property in the report.
    """

    def declare(function: Callable[..., Any]) -> Callable[..., Any]:
        function.__veryveri_property__ = name  # type: ignore[attr-defined]
        return function

    return declare


def unsafe_property(name: str) -> Callable[[Callable[..., Any]], Callable[..., Any]]:
    """Declares a property whose `ensure` clauses are trusted, not proved.

    The scope, reason and audit state are recorded in the report; a consumer
    inherits the declaration as an explicit assumption and the trust policy,
    never the strength ranking, decides whether that is acceptable.
    """

    def declare(function: Callable[..., Any]) -> Callable[..., Any]:
        function.__veryveri_property__ = name  # type: ignore[attr-defined]
        function.__veryveri_unsafe__ = True  # type: ignore[attr-defined]
        return function

    return declare


def require(condition: bool) -> None:
    """Declares a precondition of the property's input domain."""
    if not isinstance(condition, bool):
        raise TypeError("v.require expects a boolean")
    if not condition:
        raise AssertionError("v.require failed")


def ensure(condition: bool) -> None:
    """Declares a postcondition observed at this point of the execution."""
    if not isinstance(condition, bool):
        raise TypeError("v.ensure expects a boolean")
    if not condition:
        raise AssertionError("v.ensure failed")


def snapshot(value: Any) -> Any:
    """Captures the value an `old(...)` expression refers to.

    The copy is deliberate: holding a reference to a mutable object does not
    preserve its fields at the interface, so a snapshot has to be independent
    of later mutation.
    """
    return copy.deepcopy(value)


@dataclass
class _Model:
    """Declarations collected inside a `v.model` block.

    They are hints for the frontend, which reads them from the syntax tree; the
    object exists so the block can also be executed without doing anything.
    """

    initial: Any
    operations: list[Callable[..., Any]] = field(default_factory=list)
    invariants: list[Callable[..., Any]] = field(default_factory=list)
    temporal: list[tuple[str, Callable[..., Any], Callable[..., Any]]] = field(
        default_factory=list
    )


_current_model: contextvars.ContextVar[_Model | None] = contextvars.ContextVar(
    "veryveri_model", default=None
)


@contextmanager
def model(*, initial: Any) -> Iterator[_Model]:
    """Declares a finite-state model with its initial state.

    Operations inside the block are the scheduler's atomic steps; an invariant
    is checked in the initial state and after every step.  The declarations are
    also collected here, so executing the block has the same meaning as reading
    it.
    """
    state = _Model(initial=initial)
    token = _current_model.set(state)
    try:
        yield state
    finally:
        _current_model.reset(token)


def operation(function: Callable[..., Any], *, atomic: bool = True,
              enabled: Callable[..., bool] | None = None) -> Callable[..., Any]:
    """Declares one atomic operation of the enclosing model.

    `atomic` is part of the design's premise, not a tuning knob: a model is only
    applicable to production when the declared operations are atomic relative
    to each other, and the developer guarantees that.
    """
    if not atomic:
        raise ValueError(
            "v.operation declares an atomic step; split the work into separate "
            "operations instead of declaring a non-atomic one"
        )
    current = _current_model.get()
    if current is not None:
        current.operations.append(function)
    return function


def invariant(predicate: Callable[[Any], bool],
              *, on: str | None = None) -> Callable[[Any], bool]:
    """Declares a state invariant, optionally limited to operation boundaries."""
    if on is not None and "[" not in on:
        raise ValueError(
            "v.invariant(on=...) expects a boundary such as 'transfer[entry,exit]'"
        )
    current = _current_model.get()
    if current is not None:
        current.invariants.append(predicate)
    return predicate


def temporal(name: str, property: Callable[..., Any]) -> Callable[..., Any]:
    """Declares a temporal goal over the enclosing model."""
    property.__veryveri_temporal__ = name  # type: ignore[attr-defined]
    current = _current_model.get()
    if current is not None:
        current.temporal.append((name, property, property))
    return property


# `v` is the namespace verification files import; the module-level names stay
# importable for code that prefers `from veryveri import require`.
class _Namespace(ModuleType):
    pass


v = ModuleType("veryveri.v")
v.property = property
v.unsafe_property = unsafe_property
v.require = require
v.ensure = ensure
v.snapshot = snapshot
v.model = model
v.operation = operation
v.invariant = invariant
v.temporal = temporal

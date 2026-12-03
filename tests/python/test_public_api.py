"""The declaration surface has to mean something when it is executed.

Verification is static, but the same file may be imported by an editor, another
tool or a plain test run.  These checks keep the runtime meaning honest: a
declaration that is broken at run time must fail loudly rather than pass and
contradict the analysed result.
"""

from __future__ import annotations

import pytest

from veryveri import v


def test_property_records_its_name():
    @v.property("withdraw debits the amount")
    def withdraw_spec(account, amount):
        return None

    assert withdraw_spec.__veryveri_property__ == "withdraw debits the amount"


def test_unsafe_property_is_marked_as_trusted():
    @v.unsafe_property("normalize keeps the value")
    def normalize_spec(value):
        return None

    assert normalize_spec.__veryveri_unsafe__ is True


def test_require_and_ensure_hold_or_raise():
    v.require(0 <= 3 <= 10)
    v.ensure(3 - 1 == 2)

    with pytest.raises(AssertionError):
        v.require(-1 >= 0)
    with pytest.raises(AssertionError):
        v.ensure(0 == 1)


def test_conditions_must_be_booleans():
    # `v.require(0 <= amount)` is a boolean, but `v.require(amount)` would make
    # the report describe a different condition than the one checked.
    with pytest.raises(TypeError):
        v.require(1)
    with pytest.raises(TypeError):
        v.ensure("yes")


def test_snapshot_is_independent_of_later_mutation():
    account = {"balance": 10}
    before = v.snapshot(account)
    account["balance"] = 4

    assert before["balance"] == 10
    assert account["balance"] == 4


def test_model_block_collects_declarations():
    with v.model(initial={"debit": 1, "credit": 0}) as state:
        v.operation(lambda s: s)
        v.invariant(lambda s: s["debit"] + s["credit"] == 1)

    assert state.initial == {"debit": 1, "credit": 0}
    assert len(state.operations) == 1
    assert len(state.invariants) == 1


def test_operations_are_atomic_by_design():
    with pytest.raises(ValueError):
        v.operation(lambda s: s, atomic=False)


def test_invariant_boundaries_are_spelled_out():
    with pytest.raises(ValueError):
        v.invariant(lambda s: True, on="transfer")
    assert v.invariant(lambda s: True, on="transfer[entry,exit]") is not None

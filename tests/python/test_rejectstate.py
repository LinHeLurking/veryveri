"""Rejection must leave the state alone, and `old(...)` must observe entry.

`old(x)` is captured once at entry with `vv.snapshot`; `vv.old` is emitted where
the clause is, so the clause compares the state at the observation against the
entry state.  A rejected exit is observed at the rejecting guard, after the body
has run, so a debit before the refusal is visible in the witness.
"""

from __future__ import annotations

import unittest

import _support as support

REJECT_STATE = "tests/python/fixtures/rejectstate/refusals.verify.py"
LEAN = support.REPO / "build" / "backends" / "lean" / "veryveri-lean"


def _extract():
    extraction = support.extract(REJECT_STATE)
    support.assert_driver_accepts(extraction.module_text)
    return extraction


def _body(text: str, name: str) -> str:
    return text.split("func.func @" + name + "(", 1)[1].split("\n  func.func ", 1)[0]


_CLAIMS: dict | None = None


def _claims():
    global _CLAIMS
    if _CLAIMS is None:
        support.require_tools()
        if not LEAN.is_file():
            raise unittest.SkipTest("missing logic backend: " + str(LEAN))
        completed, report = support.run_verification(
            _extract().module_text,
            ["--logic-backend", str(LEAN), "--target", "proved"],
        )
        claims = support.claims_by_id(report)
        assert claims, completed.stderr
        _CLAIMS = claims
    return _CLAIMS


#===-----------------------------------------------------------------------===#
# Shape
#===-----------------------------------------------------------------------===#


def test_snapshot_is_at_entry_and_old_is_at_the_clause():
    body = _body(_extract().module_text, "close_bad")
    lines = [line.strip() for line in body.splitlines()]
    snapshot = next(index for index, line in enumerate(lines) if "vv.snapshot" in line)
    require = next(index for index, line in enumerate(lines) if line.startswith("vv.require"))
    old = next(index for index, line in enumerate(lines) if "vv.old" in line)
    guard = next(index for index, line in enumerate(lines) if line.startswith("vv.guard"))
    reject = next(index for index, line in enumerate(lines) if 'on = "reject"' in line)
    # The capture happens at entry, the observation at the rejecting guard.
    assert snapshot < require
    assert guard < old < reject < len(lines)
    assert "vv.snapshot %0 : !vv.int" in body
    assert "vv.old %1 : !vv.snapshot<!vv.int>" in body


def test_reject_clause_is_observed_after_the_body_mutation():
    text = _extract().module_text
    bad = _body(text, "close_bad")
    good = _body(text, "close_good")
    # close_bad mutates before the guard; close_good refuses before mutating.
    assert bad.index("vv.construct") < bad.index("vv.guard")
    assert good.index("vv.guard") < good.index("vv.construct")
    # One clause with `on = "reject"` per function, plus one normal clause.
    for body in (bad, good):
        assert body.count("vv.ensure ") == 2
        assert body.count('{on = "reject"}') == 1


def test_rejection_state_module_matches_golden():
    assert _extract().module_text == support.golden("rejectstate.mlir")


#===-----------------------------------------------------------------------===#
# Verdicts
#===-----------------------------------------------------------------------===#


def test_mutate_then_refuse_is_violated_with_the_debited_state():
    claim = _claims()["close_bad#ensure1"]
    assert claim["policy_result"] == "violated", claim
    assert "balance = 0" in claim["counterexample"], claim["counterexample"]
    # The normal-return clause of the same function is unaffected.
    assert _claims()["close_bad#ensure2"]["policy_result"] == "satisfied"


def test_refuse_before_mutating_is_proved():
    claims = _claims()
    assert claims["close_good#ensure1"]["policy_result"] == "satisfied"
    assert claims["close_good#ensure1"]["effective_level"] == "proved"
    assert claims["close_good#ensure2"]["policy_result"] == "satisfied"


def test_uncaptured_entry_value_is_unknown_with_a_located_gap():
    claims = _claims()
    claim = claims["close_unverifiable#ensure1"]
    assert claim["policy_result"] == "unknown", claim
    gaps = " ".join(claim["coverage_gaps"])
    assert "unbound name 'later'" in gaps or "!vv.unknown" in gaps
    assert "account.py" in gaps

"""A guard whose failure is caught: the caught branch is a real path.

The design wants the middle acceptance case to be a counterexample, not a gap:
the assertion fired, the handler caught it, and the value it returned violates
the exit clause.  The caught path is an `scf.if` else-branch whose own
`vv.ensure` is checked under the negated guard condition.
"""

from __future__ import annotations

import unittest

import _support as support

CAUGHT = "tests/python/fixtures/caught/caught.verify.py"
LEAN = support.REPO / "build" / "backends" / "lean" / "veryveri-lean"


def _extract(optimize: bool | None = None):
    extraction = support.extract(CAUGHT, optimize=optimize)
    support.assert_driver_accepts(extraction.module_text)
    return extraction


def _body(text: str, name: str) -> str:
    return text.split("func.func @" + name + "(", 1)[1].split("\n  func.func ", 1)[0]


def _claims(module_text: str):
    support.require_tools()
    if not LEAN.is_file():
        raise unittest.SkipTest("missing logic backend: " + str(LEAN))
    completed, report = support.run_verification(
        module_text, ["--logic-backend", str(LEAN), "--target", "proved"]
    )
    claims = support.claims_by_id(report)
    assert claims, completed.stderr
    return claims


#===-----------------------------------------------------------------------===#
# The emitted shape
#===-----------------------------------------------------------------------===#


def test_caught_guard_has_a_guard_and_two_exit_clauses():
    extraction = _extract()
    body = _body(extraction.module_text, "clamp_positive")
    # Not a whole-statement gap any more.
    assert "try statement" not in body
    assert extraction.gaps == []
    assert 'vv.guard' in body and 'failure = "raise"' in body
    assert body.count("vv.ensure ") == 2
    then_region, else_region = body.split("scf.if", 1)[1].split("} else {", 1)
    # Normal path: the guard runs where the source runs it.
    assert "vv.guard" in then_region
    assert "vv.ensure" in then_region
    # Caught path: the handler's value, with its own clause and no guard.
    assert "vv.ensure" in else_region
    assert "vv.guard" not in else_region
    assert "vv.int.const -1" in else_region


def test_caught_module_matches_golden():
    assert _extract().module_text == support.golden("caught.mlir")


#===-----------------------------------------------------------------------===#
# (a) and (b): both exits are checked
#===-----------------------------------------------------------------------===#


def test_normal_exit_clause_is_proved():
    claims = _claims(_extract().module_text)
    claim = claims["clamp_positive#ensure1"]
    assert claim["policy_result"] == "satisfied", claim
    assert claim["effective_level"] == "proved"
    assert claim["coverage_gaps"] == []


def test_caught_exit_is_violated_with_a_witness_not_a_gap():
    claims = _claims(_extract().module_text)
    claim = claims["clamp_positive#ensure2"]
    assert claim["policy_result"] == "violated", claim
    assert claim["coverage_gaps"] == []
    assert "else-branch" in claim["scope"], claim["scope"]
    assert "x0 = -1" in claim["counterexample"], claim["counterexample"]


#===-----------------------------------------------------------------------===#
# (c) asserts disabled
#===-----------------------------------------------------------------------===#


def test_asserts_disabled_makes_the_clause_unknown_with_the_gap():
    extraction = _extract(optimize=True)
    body = _body(extraction.module_text, "clamp_positive")
    assert "vv.int.const -1" not in body
    assert "vv.unsupported" in body
    gap = next(gap for gap in extraction.gaps if "asserts-disabled" in gap.what)
    assert gap.loc.file.endswith("clamp.py")
    assert gap.loc.line == 11
    claims = _claims(extraction.module_text)
    claim = claims["clamp_positive#ensure1"]
    assert claim["policy_result"] == "unknown", claim
    gaps = " ".join(claim["coverage_gaps"])
    assert "assert removed by the asserts-disabled configuration" in gaps
    assert "clamp.py" in gaps

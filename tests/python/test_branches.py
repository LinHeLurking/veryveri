"""`if`/`elif`/`else` in property bodies and analysed functions.

A branch is lowered to an `scf.if` region whose statements stay inside it, so
each `v.ensure` in a branch is its own claim with its own location and verdict.
"""

from __future__ import annotations

import unittest

import _support as support

BRANCHES = "tests/python/fixtures/branches/branches.verify.py"
LEAN = support.REPO / "build" / "backends" / "lean" / "veryveri-lean"


def _body(text: str, name: str) -> str:
    return text.split("func.func @" + name + "(", 1)[1].split("func.func @", 1)[0]


def _extract():
    extraction = support.extract(BRANCHES)
    support.assert_driver_accepts(extraction.module_text)
    return extraction


def _claims() -> dict:
    support.require_tools()
    if not LEAN.is_file():
        raise unittest.SkipTest("missing logic backend: " + str(LEAN))
    completed, report = support.run_verification(
        _extract().module_text, ["--logic-backend", str(LEAN), "--target", "proved"]
    )
    claims = support.claims_by_id(report)
    assert claims, completed.stderr
    return claims


def test_branch_module_matches_golden():
    assert _extract().module_text == support.golden("branches.mlir")


def test_each_branch_holds_its_own_ensure():
    extraction = _extract()
    body = _body(extraction.module_text, "classify_spec")
    assert "vv.unsupported" not in body
    assert body.count("vv.ensure ") == 2
    then_region, else_region = body.split("scf.if", 1)[1].split("} else {", 1)
    assert then_region.count("vv.ensure ") == 1
    assert else_region.count("vv.ensure ") == 1
    # Each clause keeps the location of its own source line.
    assert 'branches.verify.py":11:9' in then_region
    assert 'branches.verify.py":13:9' in else_region
    assert not extraction.gaps_for("classify_spec")


def test_elif_nests_and_production_branches_keep_their_calls():
    text = _extract().module_text
    elif_body = _body(text, "elif_spec")
    assert elif_body.count("scf.if") == 2
    assert elif_body.count("vv.ensure ") == 3
    dispatch = _body(text, "dispatch")
    then_region, else_region = dispatch.split("scf.if", 1)[1].split("} else {", 1)
    assert "@positive_step" in then_region and "@negative_step" in else_region


def test_branch_assigned_name_is_a_gap_after_the_merge():
    extraction = _extract()
    gaps = extraction.gaps_for("leak_spec")
    assert any("unbound name 'value'" in gap.what for gap in gaps)
    assert gaps[0].loc.line == 40


def test_branch_claims_get_their_own_verdicts():
    claims = _claims()
    for claim_id in ("classify_spec#ensure1", "classify_spec#ensure2"):
        assert claims[claim_id]["policy_result"] == "satisfied", claims[claim_id]
        assert claims[claim_id]["effective_level"] == "proved"
    # A wrong implementation is refuted on the branch where it is wrong, with a
    # concrete witness.
    wrong = claims["swapped_spec#ensure1"]
    assert wrong["policy_result"] == "violated"
    assert "x0 = 1" in wrong["counterexample"]
    assert claims["swapped_spec#ensure2"]["policy_result"] != "satisfied"
    # An unmodelled call makes only its own branch unknown.
    assert claims["partial_spec#ensure1"]["policy_result"] == "satisfied"
    unknown = claims["partial_spec#ensure2"]
    assert unknown["policy_result"] == "unknown"
    assert "floor" in " ".join(unknown["obligations"])
    for index in (1, 2, 3):
        assert claims[f"elif_spec#ensure{index}"]["policy_result"] == "satisfied"

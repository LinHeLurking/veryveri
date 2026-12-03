"""Boolean condition regions: `or` must put `true` on the taken side.

`a and b` is `a ? b : false`; `a or b` is `a ? true : b`.  Swapping the `or`
regions computes `not a or b`, which can turn a false property into a proved
one, so the emitted regions are asserted directly as well as end to end.
"""

from __future__ import annotations

import re
import unittest

import _support as support

BOOLS = "tests/python/fixtures/booleanops/bools.verify.py"
LEAN = support.REPO / "build" / "backends" / "lean" / "veryveri-lean"


def _extract():
    extraction = support.extract(BOOLS)
    support.assert_driver_accepts(extraction.module_text)
    return extraction


def _body(text: str, name: str) -> str:
    return text.split("func.func @" + name + "(", 1)[1].split("\n  func.func ", 1)[0]


def _first_if_regions(body: str) -> tuple[str, str]:
    then_region, rest = body.split("scf.if", 1)[1].split("} else {", 1)
    else_region = rest.split("}", 1)[0]
    return then_region, else_region


#===-----------------------------------------------------------------------===#
# Shape: which side of the `scf.if` the short-circuit constant goes
#===-----------------------------------------------------------------------===#


def test_or_yields_true_in_the_then_region():
    body = _body(_extract().module_text, "either")
    then_region, else_region = _first_if_regions(body)
    assert "arith.constant true" in then_region
    assert "vv.cmp" not in then_region
    assert 'predicate = "sgt"' in else_region and "%arg1" in else_region
    # The evaluated branch keeps the second operand, not a constant.
    assert "arith.constant" not in else_region.replace("vv.int.const 0", "")


def test_or_chain_short_circuits_left_to_right():
    body = _body(_extract().module_text, "either3")
    # `a or b or c` is `a ? true : (b ? true : c)`: two `true` yiels, and the
    # final comparison only on the innermost else path.
    short_circuit = re.compile(
        r"(%\w+) = arith\.constant true[^\n]*\n\s*scf\.yield \1 : i1[^\n]*"
    )
    matches = list(short_circuit.finditer(body))
    assert len(matches) == 2, body
    inner = body[matches[0].end():]
    assert short_circuit.search(inner), body
    assert "vv.cmp %arg2" in body[matches[1].start():]
    assert body.index("vv.cmp %arg0") < matches[0].start() < matches[1].start()


def test_and_chain_evaluates_the_rest_in_the_then_region():
    body = _body(_extract().module_text, "all_three")
    then_region, else_region = _first_if_regions(body)
    # `a ? (b ? c : false) : false`
    assert 'predicate = "sgt"' in then_region
    assert "arith.constant false" in else_region
    assert then_region.count("scf.if") == 1


def test_not_is_an_equality_against_false():
    body = _body(_extract().module_text, "neither")
    assert 'predicate = "eq"' in body
    assert "arith.constant false" in body
    # The `or` inside `not (...)` still has `true` on its then side.
    then_region, _ = _first_if_regions(body)
    assert "arith.constant true" in then_region


def test_ternary_keeps_body_and_orelse_sides():
    body = _body(_extract().module_text, "either_expr")
    outer = re.search(
        r"(%\w+) = scf\.if %\w+ -> \(!vv\.int\) \{\n"
        r"\s*(%\w+) = vv\.int\.const 1[^\n]*\n\s*scf\.yield \2 : !vv\.int[^\n]*",
        body,
    )
    assert outer, body
    tail = body[outer.end():]
    assert re.search(
        r"\} else \{\n\s*(%\w+) = vv\.int\.const 0[^\n]*", tail
    ), body


#===-----------------------------------------------------------------------===#
# The production `if ...: return a` / `return b` shape
#===-----------------------------------------------------------------------===#


def test_terminal_if_return_in_a_production_function_lowers_without_gaps():
    extraction = _extract()
    body = _body(extraction.module_text, "either")
    assert "vv.unsupported" not in body
    assert not extraction.gaps_for("either")
    # It is one returning expression now, not an early return.
    assert body.count("return ") == 1
    assert "scf.if" in body


#===-----------------------------------------------------------------------===#
# Truth table through the Lean backend
#===-----------------------------------------------------------------------===#


def test_all_boolean_truth_tables_are_proved():
    support.require_tools()
    if not LEAN.is_file():
        raise unittest.SkipTest("missing logic backend: " + str(LEAN))
    completed, report = support.run_verification(
        _extract().module_text,
        ["--logic-backend", str(LEAN), "--target", "proved"],
    )
    claims = support.claims_by_id(report)
    assert claims, completed.stderr
    expected = [
        "either_spec#ensure1",
        "either_spec#ensure2",
        "either_spec#ensure3",
        "either_spec#ensure4",
        "either3_spec#ensure1",
        "either3_spec#ensure2",
        "either3_spec#ensure3",
        "neither_spec#ensure1",
        "neither_spec#ensure2",
        "all_three_spec#ensure1",
        "all_three_spec#ensure2",
        "either_expr_spec#ensure1",
        "either_expr_spec#ensure2",
    ]
    for claim_id in expected:
        claim = claims[claim_id]
        assert claim["policy_result"] == "satisfied", (claim_id, claim)
        assert claim["effective_level"] == "proved", claim_id

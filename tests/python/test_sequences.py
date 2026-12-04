"""Lists and single-accumulator loops as the shared sequence ops.

`vv.seq.empty`/`vv.seq.append` build a sequence by value and `vv.fold` is the
left fold of one carried value over it.  A loop that is not exactly that shape
stays a located gap with the reason, and `append` on anything that may alias is
a gap: Python lists are mutable, sequences are values.
"""

from __future__ import annotations

import re

import _support as support

LEAN = support.REPO / "build" / "backends" / "lean" / "veryveri-lean"

SEQUENCES = "tests/python/fixtures/sequences/sequences.verify.py"


def _extract():
    extraction = support.extract(SEQUENCES)
    # Every emitted module has to parse and verify; the sequence ops are core
    # IR, so this is checked for the whole fixture at once.
    support.assert_driver_accepts(extraction.module_text)
    return extraction


def _body(text: str, name: str) -> str:
    return text.split("func.func @" + name + "(", 1)[1].split("\n  func.func ", 1)[0]


def _gap(extraction, owner: str, prefix: str):
    matches = [gap for gap in extraction.gaps if gap.owner == owner and gap.what.startswith(prefix)]
    assert matches, [f"{gap.owner}: {gap.what}" for gap in extraction.gaps]
    return matches[0]


#===-----------------------------------------------------------------------===#
# Folds
#===-----------------------------------------------------------------------===#


def test_weakest_is_a_fold_over_the_sequence():
    extraction = _extract()
    body = _body(extraction.module_text, "weakest")
    header = re.search(
        r'(%\w+) = vv\.fold (%\w+), (%\w+) \{binder = "dependency"\} : '
        r'!vv\.seq<!vv\.int>, !vv\.int -> !vv\.int \{',
        body,
    )
    assert header, body
    result, sequence, initial = header.groups()
    assert sequence == "%arg0" and initial == "%arg1"
    # The body binds the element and the accumulator, then yields the next
    # accumulator from an `scf.if` that picks the weaker one: the same shape as
    # the C++ `for (Level d : deps) if (rank(d) < rank(e)) e = d;`.
    arguments = re.search(r"\^bb0\((%\w+): !vv\.int, (%\w+): !vv\.int\):", body)
    assert arguments, body
    element, accumulator = arguments.groups()
    assert f'vv.cmp {element}, {accumulator} {{predicate = "slt"}}' in body
    then_region, else_region = body.split("scf.if", 1)[1].split("} else {", 1)
    assert f"scf.yield {element} : !vv.int" in then_region
    assert f"scf.yield {accumulator} : !vv.int" in else_region
    yields = re.findall(r"vv\.yield (%\w+) : !vv\.int", body)
    assert yields and yields[-1] != element and yields[-1] != accumulator
    assert f"return {result} : !vv.int" in body
    assert "vv.unsupported" not in body
    assert not extraction.gaps_for("weakest")


def test_fold_over_a_sequence_and_over_range():
    extraction = _extract()
    total = _body(extraction.module_text, "total")
    sequence = re.search(r'vv\.fold (%\w+), (%\w+) \{binder = "value"\}', total)
    assert sequence and sequence.group(1) == "%arg0"
    arguments = re.search(r"\^bb0\((%\w+): !vv\.int, (%\w+): !vv\.int\):", total)
    element, accumulator = arguments.groups()
    assert f"vv.add {accumulator}, {element}" in total
    ranged = _body(extraction.module_text, "sum_range")
    rng = re.search(r"(%\w+) = vv\.range (%\w+), (%\w+)", ranged)
    assert rng and rng.group(3) == "%arg0"
    fold = re.search(r'vv\.fold (%\w+), (%\w+) \{binder = "i"\}', ranged)
    assert fold and fold.group(1) == rng.group(1)
    assert "vv.unsupported" not in ranged


#===-----------------------------------------------------------------------===#
# Sequence construction
#===-----------------------------------------------------------------------===#


def test_list_literals_build_by_value_in_source_order():
    body = _body(_extract().module_text, "literals")
    lines = [line.strip() for line in body.splitlines()]
    empty = next(index for index, line in enumerate(lines) if "vv.seq.empty" in line)
    appends = re.findall(r"(%\w+) = vv\.seq\.append (%\w+), (%\w+)", body)
    assert [(sequence, element) for _, sequence, element in appends] == [
        ("%0", "%arg0"),
        ("%1", "%arg1"),
    ]
    positions = [index for index, line in enumerate(lines) if "vv.seq.append" in line]
    assert empty < positions[0] < positions[1]
    assert f"return {appends[-1][0]} : !vv.seq<!vv.int>" in body
    # The empty literal is typed by the return annotation.
    empty_typed = _body(_extract().module_text, "empty_literal")
    assert "vv.seq.empty : !vv.seq<!vv.int>" in empty_typed


def test_local_append_rebinds_the_sequence():
    body = _body(_extract().module_text, "local_append")
    assert "vv.seq.empty : !vv.seq<!vv.int>" in body
    appends = re.findall(r"(%\w+) = vv\.seq\.append (%\w+), (%\w+)", body)
    assert [(sequence, element) for _, sequence, element in appends] == [
        ("%0", "%arg0"),
        ("%1", "%arg1"),
    ]
    assert f"vv.len {appends[-1][0]}" in body
    assert "vv.unsupported" not in body


#===-----------------------------------------------------------------------===#
# The negative cases, each with a precise reason
#===-----------------------------------------------------------------------===#


def test_append_to_a_parameter_is_an_aliasing_gap():
    extraction = _extract()
    gap = _gap(extraction, "append_param", "append to parameter 'xs'")
    assert gap.loc.file.endswith("listops.py") and gap.loc.line == 43
    assert "Python lists alias" in gap.what
    assert "mutates the caller's list" in gap.what


def test_loop_with_an_early_return_is_a_gap_and_says_so():
    extraction = _extract()
    gap = _gap(extraction, "early_exit", "for statement is not a fold or a search")
    assert "the continuing path writes 'acc'" in gap.what
    assert gap.loc.line == 52


def test_loop_carrying_two_variables_is_a_gap_and_says_so():
    extraction = _extract()
    gap = _gap(extraction, "two_carried", "for statement is not a fold")
    assert "carries 2 variables (acc, count)" in gap.what
    assert gap.loc.line == 61


def test_untyped_and_heterogeneous_literals_are_gaps():
    extraction = _extract()
    empty = _gap(extraction, "untyped_empty", "empty list literal")
    assert "no element type can be derived" in empty.what
    mixed = _gap(extraction, "mixed", "heterogeneous list literal")
    assert "!vv.int" in mixed.what and "!vv.string" in mixed.what


#===-----------------------------------------------------------------------===#
# Golden
#===-----------------------------------------------------------------------===#


def test_sequence_module_matches_golden():
    assert _extract().module_text == support.golden("sequences.mlir")


#===-----------------------------------------------------------------------===#
# End to end through the Lean backend
#===-----------------------------------------------------------------------===#


def _claims() -> dict:
    support.require_tools()
    if not LEAN.is_file():
        import unittest

        raise unittest.SkipTest("missing logic backend: " + str(LEAN))
    completed, report = support.run_verification(
        _extract().module_text,
        ["--logic-backend", str(LEAN), "--target", "proved"],
    )
    claims = support.claims_by_id(report)
    assert claims, completed.stderr
    return claims


def test_fold_over_a_literal_reaches_proved():
    claim = _claims()["literal_fold_spec#ensure1"]
    assert claim["policy_result"] == "satisfied", claim
    assert claim["effective_level"] == "proved"


def test_unmodelled_loops_and_aliasing_stay_unknown_with_their_gaps():
    claims = _claims()
    expected = {
        "append_param_spec#ensure1": "append to parameter 'xs': Python lists alias",
        "early_exit_spec#ensure1": "the continuing path writes 'acc'",
        "two_carried_spec#ensure1": "carries 2 variables (acc, count)",
    }
    for claim_id, reason in expected.items():
        claim = claims[claim_id]
        assert claim["policy_result"] == "unknown", claim
        gaps = " ".join(claim["coverage_gaps"])
        assert reason in gaps, (claim_id, gaps)
        assert "listops.py" in gaps or "listops.py" in " ".join(claim["obligations"])

"""A property whose parameter is a dataclass: a record, not a scalar.

The property's `require` reads a record field, the `ensure` calls a production
function from another module with the whole record, and the record schema comes
from the dataclass annotations, so the IR is comparable with the C++ side.
"""

from __future__ import annotations

import unittest

import _support as support

RECORDS = "tests/python/fixtures/records/records.verify.py"
SCALAR = "tests/python/fixtures/records/scalar.verify.py"
LEAN = support.REPO / "build" / "backends" / "lean" / "veryveri-lean"

RECORD_TYPE = (
    "!vv.record<target: !vv.int, own: !vv.int, max_downgrade: !vv.int, "
    "counterexample: i1, tool_error: i1>"
)


def _extract(relative: str = RECORDS):
    extraction = support.extract(relative)
    support.assert_driver_accepts(extraction.module_text)
    return extraction


def _body(text: str, name: str) -> str:
    return text.split("func.func @" + name + "(", 1)[1].split("\n  func.func ", 1)[0]


def _claims(relative: str = RECORDS):
    support.require_tools()
    if not LEAN.is_file():
        raise unittest.SkipTest("missing logic backend: " + str(LEAN))
    completed, report = support.run_verification(
        _extract(relative).module_text,
        ["--logic-backend", str(LEAN), "--target", "proved"],
    )
    claims = support.claims_by_id(report)
    assert claims, completed.stderr
    return claims


#===-----------------------------------------------------------------------===#
# Shape
#===-----------------------------------------------------------------------===#


def test_dataclass_parameter_lowers_to_a_record():
    text = _extract().module_text
    # The property parameter and the production function parameter agree; the
    # field types come from the annotations (ints and bools), and the defaults
    # do not change the schema.
    assert f"func.func @counterexample_wins(%arg0: {RECORD_TYPE})" in text
    assert f"func.func @gate(%arg0: {RECORD_TYPE}) -> !vv.int" in text
    body = _body(text, "counterexample_wins")
    # `v.require(i.counterexample)` is a field read feeding a require.
    assert f'vv.field %arg0 {{field = "counterexample"}} : {RECORD_TYPE} -> i1' in body
    assert "vv.require" in body
    # The whole record crosses the module boundary into `gate`.
    assert f"vv.call @gate(%arg0) : ({RECORD_TYPE}) -> !vv.int" in body
    assert "vv.ensure" in body


def test_gate_has_no_gap_and_reads_the_record_in_order():
    extraction = _extract()
    gate = _body(extraction.module_text, "gate")
    assert "vv.unsupported" not in gate
    assert not extraction.gaps_for("gate")
    # Sequential `if ...: return` checks become nested conditional returns.
    assert gate.count("scf.if") == 2
    assert gate.count("vv.int.const 3") == 1 and gate.count("vv.int.const 2") == 1


def test_records_module_matches_golden():
    assert _extract().module_text == support.golden("records.mlir")


#===-----------------------------------------------------------------------===#
# Verdicts
#===-----------------------------------------------------------------------===#


def test_record_parameter_counterexample_property_is_proved():
    claim = _claims()["counterexample_wins#ensure1"]
    assert claim["policy_result"] == "satisfied", claim
    assert claim["effective_level"] == "proved"
    assert claim["coverage_gaps"] == []


def test_record_parameter_tool_error_case_is_proved():
    claim = _claims()["tool_error_spec#ensure1"]
    assert claim["policy_result"] == "satisfied", claim
    assert claim["effective_level"] == "proved"


def test_default_construction_is_a_located_gap():
    extraction = _extract()
    gaps = extraction.gaps_for("defaults_spec")
    missing = [gap for gap in gaps if "constructed without field(s)" in gap.what]
    assert missing, [gap.what for gap in gaps]
    assert "target" in missing[0].what and "counterexample" in missing[0].what
    assert missing[0].loc.file.endswith("records.verify.py")
    claims = _claims()
    claim = claims["defaults_spec#ensure1"]
    assert claim["policy_result"] == "unknown", claim
    assert "incomplete construction of GateInput" in " ".join(claim["coverage_gaps"])


def test_scalar_control_still_proves():
    claim = _claims(SCALAR)["scalar_control#ensure1"]
    assert claim["policy_result"] == "satisfied", claim
    assert claim["effective_level"] == "proved"

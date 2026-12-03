"""Model lowering tests: `with v.model(...)` to the shared finite-state IR.

Each lowering test also runs ``veryveri-opt`` on the module, and the
end-to-end tests run ``veryveri-verify`` with the TLC backend: the point of the
model IR is that the declared goals reach a checker, not that the text looks
right.
"""

from __future__ import annotations

import _support as support

REQUEST = "examples/properties/models/request.verify.py"
REQUEST_MISSING = "tests/python/fixtures/models/request_missing.verify.py"
REQUEST_INVARIANT = "tests/python/fixtures/models/request_invariant.verify.py"
LEDGER = "tests/python/fixtures/models/ledger.verify.py"
UNSUPPORTED = "tests/python/fixtures/models/unsupported.verify.py"
UNTYPED = "tests/python/fixtures/models/untyped_field.verify.py"
GUARD = "tests/python/fixtures/models/guard.verify.py"


#===-----------------------------------------------------------------------===#
# request.verify.py: the documented Python model
#===-----------------------------------------------------------------------===#


def test_request_example_lowering_matches_golden():
    extraction = support.extract(REQUEST)
    text = extraction.module_text
    assert text == support.golden("models_request.mlir")
    assert extraction.gaps == []
    support.assert_driver_accepts(text)

    # The state schema comes from the dataclass: booleans are i1 fields.
    assert "vv.model @request : !vv.record<accepted: i1, queued: i1, done: i1>" in text
    # Initial state: one construct of constants inside vv.init.
    assert "vv.init {" in text
    assert "vv.construct(%0, %1, %2)" in text
    # Exactly the two declared operations and one temporal goal; this example
    # declares no invariant.
    assert text.count("vv.operation @") == 2
    assert text.count("vv.invariant ") == 0
    assert text.count("vv.temporal ") == 1
    assert 'vv.temporal "leads_to" attributes {kind = "leads_to"}' in text


def test_request_operation_bodies_thread_state():
    text = support.extract(REQUEST).module_text
    accept = text.split("func.func @accept", 1)[1].split("func.func ", 1)[0]
    # A branch that mutates fields yields the successor state from each path.
    assert "scf.if" in accept
    assert "-> (!vv.record<accepted: i1, queued: i1, done: i1>)" in accept
    assert accept.count("scf.yield") == 2
    assert "vv.construct" in accept
    # `if not s.accepted` is modelled as a comparison, not as arith.xori,
    # because the model backend interprets comparisons and conditionals.
    assert 'predicate = "eq"' in accept
    assert "arith.xori" not in accept

    finish = text.split("func.func @finish", 1)[1].split("func.func ", 1)[0]
    # `enabled=lambda s: s.queued` becomes a leading require: the step's guard.
    assert finish.index("vv.require") < finish.index("vv.construct")


def test_request_reaches_tlc_as_bounded_proved():
    support.require_tools(tlc=True)
    extraction = support.extract(REQUEST)
    completed, report = support.run_verification(
        extraction.module_text, support.temporal_arguments()
    )
    claims = support.claims_by_id(report)
    assert claims, completed.stderr
    claim = next(iter(claims.values()))
    assert claim["claim_id"].startswith("request#temporal-")
    assert claim["claim_id"].endswith("-leads_to")
    assert claim["policy_result"] == "satisfied"
    assert claim["effective_level"] == "bounded_proved"
    assert "weak fairness" in claim["scope"]
    assert completed.returncode == 0, completed.stderr


def test_missing_done_update_is_violated():
    """Removing `s.done = True` must produce a TLC counterexample."""
    support.require_tools(tlc=True)
    extraction = support.extract(REQUEST_MISSING)
    support.assert_driver_accepts(extraction.module_text)
    completed, report = support.run_verification(
        extraction.module_text, support.temporal_arguments()
    )
    claims = support.claims_by_id(report)
    assert claims, completed.stderr
    claim = next(iter(claims.values()))
    assert claim["policy_result"] == "violated"
    assert claim["counterexample"] or claim["obligations"]
    assert completed.returncode != 0


#===-----------------------------------------------------------------------===#
# The ledger model: invariant over integers
#===-----------------------------------------------------------------------===#


def test_ledger_model_lowering_and_invariant():
    extraction = support.extract(LEDGER)
    text = extraction.module_text
    assert text == support.golden("models_ledger.mlir")
    assert extraction.gaps == []
    support.assert_driver_accepts(text)

    assert "vv.model @ledger : !vv.record<debit: !vv.int, credit: !vv.int>" in text
    assert text.count("vv.operation @") == 2
    assert text.count("vv.invariant ") == 1
    assert 'vv.invariant "invariant" {' in text
    assert "^bb0(%s: !vv.record<debit: !vv.int, credit: !vv.int>):" in text
    # The read-only operation stutters: it returns the incoming state.
    read = text.split("func.func @read_balance", 1)[1].split("func.func ", 1)[0]
    assert "return %arg0" in read


def test_ledger_invariant_is_bounded_proved():
    support.require_tools(tlc=True)
    extraction = support.extract(LEDGER)
    completed, report = support.run_verification(
        extraction.module_text, support.temporal_arguments()
    )
    claims = support.claims_by_id(report)
    assert claims, completed.stderr
    claim = next(iter(claims.values()))
    assert claim["policy_result"] == "satisfied"
    assert claim["effective_level"] == "bounded_proved"
    assert "atomic" in claim["scope"].lower()
    assert completed.returncode == 0, completed.stderr


#===-----------------------------------------------------------------------===#
# Invariants over booleans and named temporal goals
#===-----------------------------------------------------------------------===#


def test_request_with_invariant_and_named_temporal():
    support.require_tools(tlc=True)
    extraction = support.extract(REQUEST_INVARIANT)
    text = extraction.module_text
    support.assert_driver_accepts(text)
    assert "vv.invariant \"invariant\" {" in text
    assert 'vv.temporal "AcceptedCompletes" attributes {kind = "leads_to"}' in text
    # `s.done <= s.accepted` is Python's order on booleans; it is lowered to a
    # conditional, because TLA+ has no order on booleans.
    assert 'predicate = "sle"' not in text
    invariant = text.split("vv.invariant", 1)[1].split("vv.temporal", 1)[0]
    assert "scf.if" in invariant

    completed, report = support.run_verification(
        extraction.module_text, support.temporal_arguments()
    )
    claims = support.claims_by_id(report)
    assert len(claims) == 2, completed.stderr
    results = {claim["claim_id"]: claim for claim in claims.values()}
    invariant_claim = next(
        claim for claim_id, claim in results.items() if "#invariant1-" in claim_id
    )
    temporal_claim = next(
        claim for claim_id, claim in results.items() if "AcceptedCompletes" in claim_id
    )
    assert invariant_claim["policy_result"] == "satisfied"
    assert temporal_claim["policy_result"] == "satisfied"
    assert completed.returncode == 0, completed.stderr


#===-----------------------------------------------------------------------===#
# Gaps
#===-----------------------------------------------------------------------===#


def test_unmodelled_operation_construct_is_a_located_gap():
    extraction = support.extract(UNSUPPORTED)
    support.assert_driver_accepts(extraction.module_text)
    statement_gaps = [gap for gap in extraction.gaps if "for statement" in gap.what]
    assert statement_gaps, "the loop in the operation body must be an explicit gap"
    gap = statement_gaps[0]
    assert gap.loc.file.endswith("counters.py")
    assert gap.loc.line == 13
    assert "vv.unsupported" in extraction.module_text


def test_unmodelled_operation_makes_the_claim_unknown():
    support.require_tools(tlc=True)
    extraction = support.extract(UNSUPPORTED)
    completed, report = support.run_verification(
        extraction.module_text, support.temporal_arguments()
    )
    claims = support.claims_by_id(report)
    assert claims, completed.stderr
    claim = next(iter(claims.values()))
    assert claim["policy_result"] == "unknown"
    assert claim["coverage_gaps"]
    assert completed.returncode != 0


def test_untypeable_state_field_is_a_located_gap():
    extraction = support.extract(UNTYPED)
    support.assert_driver_accepts(extraction.module_text)
    field_gaps = [gap for gap in extraction.gaps if "state field" in gap.what]
    assert field_gaps
    assert "'note'" in field_gaps[0].what
    assert field_gaps[0].loc.file.endswith("untyped_field.verify.py")
    # The schema still mentions the field, but as an explicit unknown type.
    assert "note: !vv.unknown" in extraction.module_text


#===-----------------------------------------------------------------------===#
# Determinism and every model example
#===-----------------------------------------------------------------------===#


def test_model_lowering_is_deterministic():
    first = support.extract(LEDGER)
    second = support.extract(LEDGER)
    assert first.module_text == second.module_text
    assert [gap.as_json() for gap in first.gaps] == [gap.as_json() for gap in second.gaps]


def test_every_model_example_round_trips_through_driver():
    verify_files = sorted((support.REPO / "examples" / "properties" / "models").glob("*.verify.py"))
    assert verify_files, "expected model example verification files"
    for path in verify_files:
        extraction = support.extract(path.relative_to(support.REPO))
        support.assert_driver_accepts(extraction.module_text)
        assert "vv.model @" in extraction.module_text


def test_model_report_lists_operations_and_goals():
    payload = support.extract(REQUEST).as_json()
    assert len(payload["models"]) == 1
    model = payload["models"][0]
    assert model["symbol"] == "request"
    assert model["operations"] == ["accept", "finish"]
    assert [goal["claim_id"] for goal in model["goals"]] == [
        "request#temporal-leads_to-leads_to"
    ]
    assert model["goals"][0]["kind"] == "temporal"
    assert model["goals"][0]["temporal_kind"] == "leads_to"
    assert model["file"].endswith("request.verify.py")


def test_body_guard_forms_become_leading_requires():
    """`if not s.queued: return` and `v.ask(s.queued)` both mean enabledness."""
    support.require_tools(tlc=True)
    extraction = support.extract(GUARD)
    text = extraction.module_text
    support.assert_driver_accepts(text)
    assert not [gap for gap in extraction.gaps if gap.owner == "request"], extraction.gaps

    for name in ("finish_guard", "finish_ask"):
        body = text.split(f"func.func @{name}", 1)[1].split("func.func ", 1)[0]
        assert "vv.require" in body
        # The guard is leading: it precedes every constructed successor state.
        assert body.index("vv.require") < body.index("vv.construct")

    completed, report = support.run_verification(
        extraction.module_text, support.temporal_arguments()
    )
    claim = next(iter(support.claims_by_id(report).values()))
    assert claim["policy_result"] == "satisfied", completed.stderr

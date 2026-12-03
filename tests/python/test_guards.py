"""Source guards -> `vv.guard`, and the runtime_checked verdicts they earn.

The design's runtime_checked level is evidence about code that runs: a guard
must exist, refuse the bad value, precede any observable effect on entry and
immediately precede every normal return, and establish the clause by value
identity (DESIGN §4.3).  These tests pin the emitted guards and the four
verdicts a user can get: confirmed, missing entry guard, logging-only check, and
the asserts-disabled configuration.
"""

from __future__ import annotations

import os
import subprocess
import sys

import _support as support

GUARDS = "tests/python/fixtures/guards/guards.verify.py"


def _extract(optimize: bool | None = None):
    extraction = support.extract(GUARDS, optimize=optimize)
    support.assert_driver_accepts(extraction.module_text)
    return extraction


def _claims(module_text: str) -> dict[str, dict]:
    completed, report = support.run_verification(module_text)
    assert report is not None, completed.stderr
    return {claim["claim_id"]: claim for claim in report["claims"]}


def _function_body(module_text: str, name: str) -> str:
    return module_text.split(f"func.func @{name}(", 1)[1].split("\n  func.func ", 1)[0]


#===-----------------------------------------------------------------------===#
# Emission
#===-----------------------------------------------------------------------===#


def test_entry_and_exit_guards_are_emitted_where_the_source_checks():
    extraction = _extract()
    text = extraction.module_text
    quoted = _function_body(text, "quoted")

    # The contract sets the analysis target instead of a solver backend.
    assert 'attributes {vv.target = "runtime_checked"}' in text
    # Entry guard: `if cost < 0 or rate < 0` negated into the conjunction the
    # two `require` clauses name.
    assert 'vv.guard %4 {kind = "entry", failure = "raise"}' in quoted
    assert "arith.andi" in quoted
    # Exit guard: immediately before `return`, and the ensure carries the same
    # source position so the analysis can attribute the clause to it.
    exit_guard = [line for line in quoted.splitlines() if 'kind = "exit"' in line]
    assert len(exit_guard) == 1
    assert 'failure = "raise"' in exit_guard[0]
    guard_loc = exit_guard[0].rsplit("loc(", 1)[1]
    ensure_line = next(line for line in quoted.splitlines() if "vv.ensure" in line)
    assert ensure_line.endswith("loc(" + guard_loc), ensure_line
    # The ensure (so the claim exists) comes before the guard, and the guard is
    # the operation immediately before the return.
    lines = [line.strip() for line in quoted.splitlines() if line.strip()]
    return_index = next(i for i, line in enumerate(lines) if line.startswith("return"))
    assert lines[return_index - 1].startswith("vv.guard")
    assert lines[return_index - 2].startswith("vv.ensure")


def test_contract_can_be_a_comment_block_above_the_def():
    text = _extract().module_text
    commented = _function_body(text, "commented")
    assert 'vv.target = "runtime_checked"' in text
    assert 'kind = "entry"' in commented and 'kind = "exit"' in commented


#===-----------------------------------------------------------------------===#
# Verdicts
#===-----------------------------------------------------------------------===#


def test_guarded_function_is_satisfied_at_runtime_checked():
    claims = _claims(_extract().module_text)
    claim = claims["quoted#ensure1"]
    assert claim["policy_result"] == "satisfied"
    assert claim["effective_level"] == "runtime_checked"
    assert claim["checker"] == "guard-analysis 1"
    assert claim["coverage_gaps"] == []


def test_missing_entry_guard_is_unknown_and_names_it():
    claims = _claims(_extract().module_text)
    claim = claims["missing_entry#ensure1"]
    assert claim["policy_result"] == "unknown"
    assert claim["effective_level"] == "none"
    obligations = " ".join(claim["obligations"])
    assert "entry clause" in obligations
    assert "no entry guard exists" in obligations


def test_logging_only_check_is_not_credited():
    extraction = _extract()
    logged = _function_body(extraction.module_text, "logged")
    # The check is recorded, not dropped: it just does not refuse anything.
    assert 'failure = "log"' in logged
    claims = _claims(extraction.module_text)
    claim = claims["logged#ensure1"]
    assert claim["policy_result"] == "unknown"
    obligations = " ".join(claim["obligations"])
    assert "logs and continues" in obligations


def test_asserts_are_guards_when_they_run():
    claims = _claims(_extract().module_text)
    claim = claims["asserted#ensure1"]
    assert claim["policy_result"] == "satisfied"
    assert claim["effective_level"] == "runtime_checked"


#===-----------------------------------------------------------------------===#
# asserts-disabled configuration
#===-----------------------------------------------------------------------===#


def test_assert_disabled_emits_a_gap_instead_of_a_guard():
    extraction = _extract(optimize=True)
    text = extraction.module_text
    asserted = _function_body(text, "asserted")
    assert "vv.guard" not in asserted
    assert "vv.unsupported" in asserted
    assert "asserts-disabled" in asserted
    gap = next(gap for gap in extraction.gaps if "asserts-disabled" in gap.what)
    assert gap.loc.file.endswith("pricing.py")
    assert gap.loc.line == 59

    claims = _claims(text)
    claim = claims["asserted#ensure1"]
    assert claim["policy_result"] == "unknown"
    gaps = " ".join(claim["coverage_gaps"])
    assert "path not analysed: assert removed by the asserts-disabled" in gaps


def test_cli_optimize_flag_matches_the_configuration():
    environment = dict(os.environ)
    environment["PYTHONPATH"] = str(support.FRONTEND)
    completed = subprocess.run(
        [
            sys.executable,
            "-m",
            "veryveri_frontend",
            "extract",
            GUARDS,
            "--optimize",
        ],
        capture_output=True,
        text=True,
        cwd=support.REPO,
        env=environment,
    )
    assert completed.returncode == 0, completed.stderr
    assert 'vv.unsupported {what = "assert removed by the asserts-disabled' in completed.stdout


#===-----------------------------------------------------------------------===#
# Paths the analysis must not credit
#===-----------------------------------------------------------------------===#


def test_guard_inside_a_swallowing_try_is_a_gap_not_a_guard():
    extraction = _extract()
    swallowed = _function_body(extraction.module_text, "swallowed")
    assert "vv.guard" not in swallowed
    try_gaps = [gap for gap in extraction.gaps if "try statement" in gap.what]
    assert try_gaps and try_gaps[0].loc.line == 86

    claims = _claims(extraction.module_text)
    claim = claims["swallowed#ensure1"]
    assert claim["policy_result"] == "unknown"
    gaps = " ".join(claim["coverage_gaps"])
    assert "path not analysed: try statement" in gaps


#===-----------------------------------------------------------------------===#
# Golden output
#===-----------------------------------------------------------------------===#


def test_guard_module_matches_golden():
    extraction = _extract()
    assert extraction.module_text == support.golden("guards.mlir")

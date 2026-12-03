"""Rejection paths from Python: `else reject`, `on reject` and the reject guard.

A rejection is an explicit refusal path with its own clauses (DESIGN 4.4).  The
frontend emits the reject guard, `vv.require {on_reject}` and one `vv.ensure`
per clause, with `on = "reject"` for the refusal side; the Lean backend then
checks each exit kind separately.
"""

from __future__ import annotations

import os
import subprocess
import sys
import unittest

import _support as support

REFUSALS = 'tests/python/fixtures/reject/refusals.verify.py'
LEAN = support.REPO / 'build' / 'backends' / 'lean' / 'veryveri-lean'


def _body(text: str, name: str) -> str:
    return text.split('func.func @' + name + '(', 1)[1].split('func.func @', 1)[0]


def _extract():
    extraction = support.extract(REFUSALS)
    support.assert_driver_accepts(extraction.module_text)
    return extraction


def _claims() -> dict:
    support.require_tools()
    if not LEAN.is_file():
        raise unittest.SkipTest('missing logic backend: ' + str(LEAN))
    completed, report = support.run_verification(
        _extract().module_text, ['--logic-backend', str(LEAN), '--target', 'proved']
    )
    claims = support.claims_by_id(report)
    assert claims, completed.stderr
    return claims


#===-----------------------------------------------------------------------===#
# Emission
#===-----------------------------------------------------------------------===#


def test_rejecting_contract_emits_guard_require_and_two_ensures():
    extraction = _extract()
    body = _body(extraction.module_text, 'accepts')
    lines = [line.strip() for line in body.splitlines()]
    assert any(line.startswith('vv.require') and '{on_reject}' in line for line in lines)
    assert any(
        line.startswith('vv.guard') and 'kind = "entry", failure = "reject"' in line
        for line in lines
    )
    ensures = [line for line in lines if line.startswith('vv.ensure')]
    assert len(ensures) == 2
    assert sum('{on = "reject"}' in line for line in ensures) == 1
    # The refusal clause sits after the reject guard, the return clause carries
    # the returned value.
    guard_index = next(i for i, line in enumerate(lines) if line.startswith('vv.guard'))
    reject_index = next(i for i, line in enumerate(lines) if 'on = "reject"' in line)
    assert guard_index < reject_index
    assert any('result %' in line for line in ensures)


def test_reject_module_matches_golden():
    assert _extract().module_text == support.golden('reject.mlir')


#===-----------------------------------------------------------------------===#
# Verdicts through the Lean backend
#===-----------------------------------------------------------------------===#


def test_correct_reject_contract_is_proved_on_both_exits():
    claims = _claims()
    for claim_id in ('accepts#ensure1', 'accepts#ensure2'):
        claim = claims[claim_id]
        assert claim['policy_result'] == 'satisfied', claim
        assert claim['effective_level'] == 'proved'


def test_wrong_reject_clause_is_violated_with_a_witness():
    claims = _claims()
    wrong = claims['wrong_reject#ensure1']
    assert wrong['policy_result'] == 'violated'
    assert 'x0 = -1' in wrong['counterexample']
    assert 'refusals.py' in wrong['counterexample']
    # The normal-return side of the same function is unaffected.
    assert claims['wrong_reject#ensure2']['policy_result'] == 'satisfied'


def test_missing_rejecting_branch_is_unknown_with_a_located_gap():
    claims = _claims()
    claim = claims['never_rejects#ensure1']
    assert claim['policy_result'] == 'unknown'
    gaps = ' '.join(claim['coverage_gaps'])
    assert 'no rejection path reaches this observation' in gaps
    assert 'refusals.py' in ' '.join(claim['obligations'])
    # Nothing refuses a negative input, so the function returns normally where
    # its own `require ... else reject` forbids it: a violation of the contract,
    # located at the require, with a concrete input.
    unguarded = claims['never_rejects#ensure2']
    assert unguarded['policy_result'] == 'violated'
    assert 'x0 = -1' in unguarded['counterexample']
    assert 'refusals.py:34' in ' '.join(unguarded['obligations'])


#===-----------------------------------------------------------------------===#
# Contract clauses are pytest items
#===-----------------------------------------------------------------------===#


def test_report_lists_contract_claims_in_core_order():
    functions = {entry['symbol']: entry for entry in _extract().as_json()['functions']}
    claims = functions['accepts']['claims']
    assert [claim['claim_id'] for claim in claims] == ['accepts#ensure1', 'accepts#ensure2']
    # ensure1 is the refusal clause (emitted at the reject guard), ensure2 the
    # normal-return clause; each keeps its own contract line.
    assert [claim['line'] for claim in claims] == [10, 9]


def test_contract_clauses_are_collected_as_items():
    support.require_tools()
    if not LEAN.is_file():
        raise unittest.SkipTest('missing logic backend: ' + str(LEAN))
    environment = dict(os.environ)
    environment['PYTHONPATH'] = str(support.FRONTEND)
    environment['VERYVERI_VERIFY'] = (
        str(support.VERIFY) + ' --logic-backend ' + str(LEAN) + ' --target proved'
    )
    completed = subprocess.run(
        [sys.executable, '-m', 'pytest', REFUSALS, *support.plugin_arguments(), '-v'],
        capture_output=True,
        text=True,
        cwd=support.REPO,
        env=environment,
        timeout=600,
    )
    output = completed.stdout + completed.stderr
    assert REFUSALS + '::accepts.ensure1 PASSED' in output, output
    assert REFUSALS + '::accepts.ensure2 PASSED' in output
    assert REFUSALS + '::wrong_reject.ensure1 FAILED' in output
    assert REFUSALS + '::wrong_reject.ensure2 PASSED' in output
    assert REFUSALS + '::never_rejects.ensure1 FAILED' in output
    assert 'verdict: violated' in output
    assert 'counterexample: x0 = -1' in output
    assert 'no rejection path reaches this observation' in output
    assert 'claim wrong_reject#ensure1' in output

'''Early-exit searches as vv.any, and the loop shapes that stay gaps.

A for loop that leaves early on a condition and carries no state is a search:
vv.any is true as soon as one element satisfies the exit test and false on an
empty sequence.  The exit path belongs to the then edge, the code after the loop
to the else edge.  Every other shape is a located gap that names why.
'''

from __future__ import annotations

import re
import unittest

import _support as support

LOOPS = 'tests/python/fixtures/loops/loops.verify.py'
RECORD = 'tests/python/fixtures/loops/record_search.verify.py'
LEAN = support.REPO / 'build' / 'backends' / 'lean' / 'veryveri-lean'


def _extract(path=LOOPS):
    extraction = support.extract(path)
    support.assert_driver_accepts(extraction.module_text)
    return extraction


def _body(text, name):
    return text.split('func.func @' + name + '(', 1)[1].split('\n  func.func ', 1)[0]


def _gap(extraction, owner, prefix):
    matches = [gap for gap in extraction.gaps if gap.owner == owner and gap.what.startswith(prefix)]
    assert matches, [f'{gap.owner}: {gap.what}' for gap in extraction.gaps]
    return matches[0]


def test_search_with_exit_write_is_vv_any_without_a_gap():
    extraction = _extract()
    body = _body(extraction.module_text, 'exit_with_write')
    assert not extraction.gaps_for('exit_with_write')
    assert 'vv.unsupported' not in body
    header = re.search(r'(%\w+) = vv\.any %arg0 \{binder = "x"\} : !vv\.seq<!vv\.int>', body)
    assert header, body
    # The exit path (write folded into the return) is the then edge, the code
    # after the loop is the else edge.
    edge = re.search(r'scf\.if ' + re.escape(header.group(1)) + r' -> \(!vv\.int\) \{', body)
    assert edge, body
    then_region, else_region = body.split(edge.group(0), 1)[1].split('} else {', 1)
    assert 'vv.int.const 7' in then_region
    assert 'vv.int.const 0' in else_region
    assert body.count('return ') == 1


def test_search_over_records_uses_the_record_as_element_type():
    extraction = _extract(RECORD)
    body = _body(extraction.module_text, 'violation_code')
    assert not extraction.gaps_for('violation_code')
    assert 'vv.unsupported' not in body
    assert 'vv.any' in body and '{binder = "s"}' in body
    assert '^bb0(%2: !vv.record<status: !vv.string, digest: !vv.string>)' in body
    assert body.count('vv.field') == 3


def test_generator_any_lowers_to_vv_any_not_quantify():
    extraction = _extract()
    text = extraction.module_text
    body = _body(text, 'has_negative')
    assert 'vv.any %arg0 {binder = "x"}' in body
    assert 'vv.quantify' not in text
    spec = _body(text, 'generator_spec')
    assert 'vv.any' in spec and 'vv.call @has_negative' in spec


def test_continuing_write_is_a_gap_naming_the_write():
    extraction = _extract()
    gap = _gap(extraction, 'continuing_write', 'for statement is not a fold or a search')
    assert "the continuing path writes 'seen'" in gap.what
    assert gap.loc.file.endswith('loops.py') and gap.loc.line == 35
    body = _body(extraction.module_text, 'continuing_write')
    assert 'vv.any' not in body
    # The function result after the unmodelled loop is unknown, never the
    # fall-through value.
    assert re.search(r'return (%\w+) : !vv\.int', body)
    last = re.findall(r'(%\w+) = vv\.unsupported', body)[-1]
    assert f'return {last} : !vv.int' in body


def test_for_else_and_exit_reading_the_binder_are_gaps():
    extraction = _extract()
    assert 'a for/else clause' in _gap(extraction, 'with_else', 'for statement is not a fold or a search').what
    gap = _gap(extraction, 'exit_reads_binder', 'for statement is not a fold or a search')
    assert "reads the loop variable 'x'" in gap.what


def test_loops_modules_match_golden():
    assert _extract().module_text == support.golden('loops.mlir')
    assert _extract(RECORD).module_text == support.golden('record_search.mlir')


def test_record_search_end_to_end_when_the_driver_knows_vv_any():
    support.require_tools()
    if not LEAN.is_file():
        raise unittest.SkipTest('missing logic backend: ' + str(LEAN))
    extraction = _extract(RECORD)
    completed, report = support.run_verification(
        extraction.module_text, ['--logic-backend', str(LEAN), '--target', 'proved']
    )
    if report is None:
        if 'vv.any' in completed.stderr:
            raise unittest.SkipTest('veryveri-verify predates vv.any: rebuild the driver')
        raise AssertionError(completed.stderr)
    claim = support.claims_by_id(report)['gate_spec#ensure1']
    assert claim['policy_result'] in ('satisfied', 'unknown'), claim
    if claim['policy_result'] == 'unknown':
        assert claim['coverage_gaps'] or claim['obligations'], claim

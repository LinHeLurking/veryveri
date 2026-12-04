#!/usr/bin/env python3
"""Protocol regression suite for the VeryVeri Lean backend.

Every case runs the real backend on a real `.mlir` module and a real task JSON
and checks the `veryveri.result` it wrote.  The suite enforces the two rules the
backend must never break:

  * only a clean Lean kernel acceptance may produce kind/level `proved`;
  * a gap, timeout, unfinished proof or unproved obligation must carry the
    source location of the remaining obligation and must never be reported as
    `proved`.

The `sorry`/failed-proof gate is exercised against a real Lean log through the
backend's `--diagnose-log` self-check, so the axiom filter is tested on kernel
output rather than on a mock.
"""

import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
CASES = os.path.join(HERE, "cases")

ALLOWED_AXIOMS = {"propext", "Quot.sound", "Classical.choice"}


def task(claim_id, file, line, column=0, function="", predicate="",
         entry_conditions=(), domain="", theorems=()):
    return {
        "schema": "veryveri.task",
        "version": 1,
        "kind": "logic",
        "claim_id": claim_id,
        "source_digest": "tests/lean",
        "module_digest": "tests/lean",
        "origin": {
            "file": file,
            "start": {"line": line, "column": column},
            "end": {"line": line, "column": column},
        },
        "domain": domain,
        "exit": "return",
        "limits": {"timeout_ms": 30000, "max_states": 100000, "max_depth": 100},
        "dependencies": [],
        "logic": {
            "function": function,
            "predicate": predicate or "ensure@%d" % line,
            "entry_conditions": list(entry_conditions),
            "observations": ["result"],
            "theorems": list(theorems),
        },
    }


CASES_LIST = [
    {
        "name": "int-add-math",
        "module": "int-add-math.mlir",
        "task": task("f#ensure1", "int_add.py", 5, 5, function="f"),
        "expect": {
            "kind": "proved",
            "level": "proved",
            "theorem_contains": "vv_claim_f_proved",
        },
    },
    {
        "name": "withdraw-record",
        "module": "withdraw-record.mlir",
        "task": task("withdraw#ensure1", "ledger.py", 16, 5,
                     function="ledger.withdraw",
                     entry_conditions=["require@10"]),
        "expect": {
            "kind": "proved",
            "level": "proved",
            "premises_contain": ["require@10"],
            "scope_contains": "VvRec_",
        },
    },
    {
        "name": "int-overflow",
        "module": "int-overflow.mlir",
        "task": task("inc#ensure1", "int_add.c", 4, 3, function="inc"),
        "expect": {
            "kind": "unknown",
            "level": "none",
            "obligations": [{"line": 3, "what_contains": "overflow"}],
            "gaps_contain": ["overflow"],
            "proof_present": True,
            "premises_contain": ["assumed: no signed 32-bit overflow"],
        },
    },
    {
        "name": "int-overflow-domain",
        "module": "int-overflow-domain.mlir",
        "task": task("inc_dom#ensure1", "int_add_dom.c", 5, 3,
                     function="inc_dom",
                     entry_conditions=["require@3"]),
        "expect": {
            "kind": "proved",
            "level": "proved",
            "obligations": [],
            "gaps_contain": [],
        },
    },
    {
        "name": "withdraw-mutated",
        "module": "withdraw-mutated.mlir",
        "task": task("withdraw_bug#ensure1", "ledger_bug.py", 16, 5,
                     function="withdraw_bug",
                     entry_conditions=["require@10"]),
        "expect": {
            "kind": "violated",
            "level": "none",
            "trace_contains": ["predicate false at ledger_bug.py:16:5"],
        },
    },
    {
        "name": "decrement",
        "module": "decrement.mlir",
        "task": task("decrement#ensure1", "dec.c", 4, 3, function="decrement"),
        "expect": {
            "kind": "violated",
            "level": "none",
            "trace_contains": ["x0 = 0"],
        },
    },
    {
        "name": "opaque-call",
        "module": "opaque.mlir",
        "task": task("opaque#ensure1", "op.c", 4, 3, function="opaque"),
        "expect": {
            "kind": "unknown",
            "level": "none",
            "obligations": [{"line": 3, "column": 8,
                             "what_contains": "translation gap"}],
            "gaps_contain": ["native.batch"],
        },
    },
    {
        "name": "slice-isolation-proved",
        "module": "slice-isolation.mlir",
        "task": task("isolation#ensure1", "iso.c", 3, 3, function="isolation"),
        "expect": {"kind": "proved", "level": "proved"},
    },
    {
        "name": "slice-isolation-gap",
        "module": "slice-isolation.mlir",
        "task": task("isolation#ensure2", "iso.c", 5, 3, function="isolation"),
        "expect": {
            "kind": "unknown",
            "level": "none",
            "obligations": [{"line": 4, "column": 8}],
        },
    },
    {
        "name": "nonlinear-unproved",
        "module": "nonlinear.mlir",
        "task": task("square#ensure1", "sq.c", 4, 3, function="square"),
        "expect": {
            "kind": "unknown",
            "level": "none",
            "proof_present": False,
            "obligations": [{"line": 4}],
        },
    },
    {
        "name": "division-domain",
        "module": "division.mlir",
        "task": task("div#ensure1", "div.c", 4, 3, function="div"),
        "expect": {
            "kind": "unknown",
            "level": "none",
            "obligations": [{"line": 3, "column": 10,
                             "what_contains": "divisor"}],
            "gaps_contain": ["divisor"],
            "premises_contain": ["assumed: division requires a nonzero divisor"],
        },
    },
    {
        "name": "call-inline",
        "module": "call-inline.mlir",
        "task": task("caller#ensure1", "call.c", 8, 3, function="caller"),
        "expect": {"kind": "proved", "level": "proved"},
    },
    {
        "name": "reject-path-proved",
        "module": "reject-path.mlir",
        "task": dict(task("reject_neg#ensure1", "rej.c", 6, 3,
                          function="reject_neg"), exit="reject"),
        "expect": {
            "kind": "proved",
            "level": "proved",
            "scope_contains": "refuses",
            "premises_contain": ["refuses"],
        },
    },
    {
        "name": "reject-wrong-clause-violated",
        "module": "reject-wrong.mlir",
        "task": dict(task("reject_neg#ensure1", "rej.c", 6, 3,
                          function="reject_neg"), exit="reject"),
        "expect": {
            "kind": "violated",
            "level": "none",
            "scope_contains": "refuses",
            "trace_contains": ["x0 = -1", "predicate false at rej.c:6:3"],
        },
    },
    {
        "name": "reject-normal-return-proved",
        "module": "reject-path.mlir",
        "task": task("reject_neg#ensure2", "rej.c", 7, 3,
                     function="reject_neg"),
        "expect": {
            "kind": "proved",
            "level": "proved",
            "scope_contains": "passes (its condition holds)",
        },
    },
    {
        "name": "reject-none-gap",
        "module": "reject-none.mlir",
        "task": dict(task("never_rejects#ensure1", "nr.c", 4, 3,
                          function="never_rejects"), exit="reject"),
        "expect": {
            "kind": "unknown",
            "level": "none",
            "gaps_contain": ["no rejection path"],
            "obligations": [{"line": 4, "column": 3}],
        },
    },
    {
        "name": "reject-no-path-gap",
        "module": "reject-exit.mlir",
        "task": dict(task("guard#ensure1", "guard.c", 4, 3, function="guard"),
                     exit="reject"),
        "expect": {
            "kind": "unknown",
            "level": "none",
            "gaps_contain": ["no rejection path"],
            "obligations": [{"line": 4, "column": 3}],
        },
    },
    {
        "name": "reject-vacuous-unreachable",
        "module": "reject-vacuous.mlir",
        "task": dict(task("vacuous#ensure1", "vac.c", 8, 3, function="vacuous",
                          entry_conditions=["require@4"]), exit="reject"),
        "expect": {
            "kind": "unknown",
            "level": "none",
            "proof_present": False,
            "gaps_contain": ["the rejection path is unreachable"],
            "obligations": [{"line": 8, "column": 3, "what_contains": "unreachable"}],
        },
    },
    {
        "name": "on-reject-normal-return-proved",
        "module": "on-reject-return.mlir",
        "task": task("guarded#ensure1", "orj.c", 7, 3, function="guarded",
                     entry_conditions=["require@4"]),
        "expect": {
            "kind": "proved",
            "level": "proved",
            "scope_contains": "on_reject contract at",
            "premises_contain": ["on_reject require at"],
        },
    },
    {
        "name": "on-reject-normal-return-violated",
        "module": "on-reject-bug.mlir",
        "task": task("unguarded#ensure1", "orb.c", 6, 3, function="unguarded",
                     entry_conditions=["require@4"]),
        "expect": {
            "kind": "violated",
            "level": "none",
            "trace_contains": ["x0 = -1", "normal return reached at orb.c:6:3"],
            "obligations": [{"line": 4, "column": 3, "what_contains": "on_reject"}],
        },
    },
    {
        "name": "predicate-not-a-reference",
        "module": "int-add-math.mlir",
        "task": dict(task("f#ensure1", "int_add.py", 5, 5, function="f"),
                     logic=dict(task("f#ensure1", "int_add.py", 5, 5,
                                     function="f")["logic"],
                                predicate="result > x")),
        "expect": {
            "kind": "unknown",
            "level": "none",
            "gaps_contain": ["free-form predicate"],
        },
    },
    {
        "name": "switch-return-multiblock",
        "module": "switch-return.mlir",
        "task": task("rank_caller#ensure1", "switch.c", 19, 3,
                     function="rank_caller"),
        "expect": {
            "kind": "proved",
            "level": "proved",
            "obligations": [],
            "gaps_contain": [],
        },
    },
    {
        "name": "join-with-block-argument",
        "module": "join-record.mlir",
        "task": task("join_caller#ensure1", "ledger.cpp", 21, 3,
                     function="join_caller"),
        "expect": {
            "kind": "proved",
            "level": "proved",
            "obligations": [],
            "gaps_contain": [],
        },
    },
    {
        "name": "recursive-callee",
        "module": "recursive.mlir",
        "task": task("rec_caller#ensure1", "rec.c", 7, 3,
                     function="rec_caller"),
        "expect": {
            "kind": "unknown",
            "level": "none",
            "gaps_contain": ["recursive call"],
            "obligations": [{"line": 2}, {"line": 1}],
        },
    },
    {
        "name": "chained-comparison-condition",
        "module": "chained-comparison.mlir",
        "task": task("withdraw_spec#ensure1", "ledger.verify.py", 11, 5,
                     function="withdraw_spec",
                     entry_conditions=["require@9"]),
        "expect": {
            "kind": "proved",
            "level": "proved",
        },
    },
    {
        "name": "nested-ensure-region",
        "module": "nested-ensure.mlir",
        "task": task("nested#ensure1", "p.py", 10, 9, function="nested",
                     entry_conditions=["require@8"]),
        "expect": {
            "kind": "proved",
            "level": "proved",
            "scope_contains": "then-branch of `scf.if`",
        },
    },
    {
        "name": "four-branch-a",
        "module": "four-branch.mlir",
        "task": task("four#ensure1", "four.c", 5, 5, function="four"),
        "expect": {
            "kind": "proved",
            "level": "proved",
            "scope_contains": "then-branch of `scf.if`",
        },
    },
    {
        "name": "four-branch-b",
        "module": "four-branch.mlir",
        "task": task("four#ensure3", "four.c", 8, 5, function="four"),
        "expect": {
            "kind": "proved",
            "level": "proved",
            "scope_contains": "else-branch of `scf.if`",
        },
    },
    {
        "name": "four-branch-c",
        "module": "four-branch.mlir",
        "task": task("four#ensure2", "four.c", 6, 5, function="four"),
        "expect": {
            "kind": "violated",
            "level": "none",
            "scope_contains": "then-branch of `scf.if`",
            "trace_contains": ["predicate false at four.c:6:5"],
        },
    },
    {
        "name": "four-branch-d",
        "module": "four-branch.mlir",
        "task": task("four#ensure4", "four.c", 12, 5, function="four"),
        "expect": {
            "kind": "unknown",
            "level": "none",
            "obligations": [{"line": 11, "column": 8}],
            "gaps_contain": ["native.batch"],
        },
    },
    {
        "name": "cfg-block-then",
        "module": "cfg-blocks.mlir",
        "task": task("branches#ensure1", "b.cpp", 8, 5, function="branches",
                     entry_conditions=["require@6"]),
        "expect": {
            "kind": "proved",
            "level": "proved",
            "scope_contains": "then-edge of `cf.cond_br`",
            "premises_contain": ["require@6"],
        },
    },
    {
        "name": "cfg-block-else",
        "module": "cfg-blocks.mlir",
        "task": task("branches#ensure2", "b.cpp", 10, 5, function="branches",
                     entry_conditions=["require@6"]),
        "expect": {
            "kind": "proved",
            "level": "proved",
            "scope_contains": "else-edge of `cf.cond_br`",
        },
    },
    {
        "name": "cfg-block-violated",
        "module": "cfg-blocks-bug.mlir",
        "task": task("branches#ensure2", "b.cpp", 10, 5, function="branches",
                     entry_conditions=["require@6"]),
        "expect": {
            "kind": "violated",
            "level": "none",
            "trace_contains": ["x0 = -1", "predicate false at b.cpp:10:5"],
        },
    },
    {
        "name": "cfg-join-merged",
        "module": "cfg-join.mlir",
        "task": task("after_join#ensure1", "j.c", 7, 5, function="after_join"),
        "expect": {
            "kind": "proved",
            "level": "proved",
        },
    },
    {
        "name": "paths-composition-proved",
        "module": "composition-paths-proved.mlir",
        "task": task("A#ensure1", "comp.c", 21, 3, function="A"),
        "expect": {
            "kind": "proved",
            "level": "proved",
            "paths": {
                "count": 3,
                "verdicts": ["proved", "proved", "proved"],
                "callees": [["A", "B", "C"], ["A", "B", "D"], ["A", "B"]],
            },
        },
    },
    {
        "name": "paths-composition-wrong-callee",
        "module": "composition-paths-wrong.mlir",
        "task": task("A#ensure1", "comp.c", 21, 3, function="A"),
        "expect": {
            "kind": "violated",
            "level": "none",
            "trace_contains": ["x0 = -1", "predicate false at comp.c:21:3"],
            "paths": {
                "count": 3,
                "verdicts": ["proved", "violated", "proved"],
                "callees": [["A", "B", "C"], ["A", "B", "D"], ["A", "B"]],
            },
        },
    },
    {
        "name": "paths-composition-unmodelled-call",
        "module": "composition-paths-unknown.mlir",
        "task": task("A#ensure1", "comp.c", 21, 3, function="A"),
        "expect": {
            "kind": "unknown",
            "level": "none",
            "gaps_contain": ["native.d"],
            "paths": {
                "count": 3,
                "verdicts": ["proved", "unknown", "proved"],
                "callees": [["A", "B", "C"], ["A", "B", "D"], ["A", "B"]],
            },
        },
    },
    {
        "name": 'seq-fold-empty-proved',
        "module": 'seq-fold-empty.mlir',
        "task": task('weakest_empty#ensure1', 'seq.c', 12, 3, function='weakest_empty'),
        "expect": {'kind': 'proved', 'level': 'proved'},
    },
    {
        "name": 'seq-fold-two-proved',
        "module": 'seq-fold-two.mlir',
        "task": task('two_ok#ensure1', 'seq.c', 14, 3, function='two_ok'),
        "expect": {'kind': 'proved', 'level': 'proved'},
    },
    {
        "name": 'seq-fold-two-wrong-violated',
        "module": 'seq-fold-two.mlir',
        "task": task('two_wrong#ensure1', 'seq.c', 30, 3, function='two_wrong'),
        "expect": {'kind': 'violated', 'level': 'none', 'trace_contains': ['x0 = 0', 'x1 = -1', 'predicate false at seq.c:30:3']},
    },
    {
        "name": 'seq-len-proved',
        "module": 'seq-len.mlir',
        "task": task('len_one#ensure1', 'seq.c', 7, 3, function='len_one'),
        "expect": {'kind': 'proved', 'level': 'proved'},
    },
    {
        "name": "seq-fold-symbolic-inductive",
        "module": "seq-fold-symbolic.mlir",
        "task": task("weakest_symbolic#ensure1", "seq.c", 13, 3,
                     function="weakest_symbolic"),
        "expect": {
            "kind": "proved",
            "level": "proved",
            "premises_contain": ["inductive over d"],
        },
    },
    {
        "name": 'gap-refuted-branch-proved',
        "module": 'gap-refuted.mlir',
        "task": task('refuted#ensure1', 'gap.c', 12, 3, function='refuted'),
        "expect": {'kind': 'proved', 'level': 'proved'},
    },
    {
        "name": 'gap-unrefuted-branch-unknown',
        "module": 'gap-unrefuted.mlir',
        "task": task('unrefuted#ensure1', 'gap.c', 12, 3, function='unrefuted'),
        "expect": {'kind': 'unknown', 'level': 'none', 'gaps_contain': ['native.risky'], 'obligations': [{'line': 5, 'column': 10}]},
    },
    {
        "name": "switch-symbolic-keeps-all-paths",
        "module": "switch-symbolic.mlir",
        "task": task("sym_caller#ensure1", "sw.c", 14, 3, function="sym_caller"),
        "expect": {
            "kind": "proved",
            "level": "proved",
            "paths": {
                "count": 3,
                "verdicts": ["proved", "proved", "proved"],
            },
        },
    },
    {
        "name": "switch-constant-selects-one-path",
        "module": "switch-constant.mlir",
        "task": task("const_caller#ensure1", "sw.c", 14, 3, function="const_caller"),
        "expect": {
            "kind": "proved",
            "level": "proved",
            "paths": {"count": 0},
        },
    },
    {
        "name": 'seq-index-in-bounds',
        "module": 'seq-index.mlir',
        "task": task('in_bounds#ensure1', 'idx.c', 9, 3, function='in_bounds'),
        "expect": {'kind': 'proved', 'level': 'proved'},
    },
    {
        "name": 'seq-index-out-of-bounds',
        "module": 'seq-index.mlir',
        "task": task('out_of_bounds#ensure1', 'idx.c', 19, 3, function='out_of_bounds'),
        "expect": {'kind': 'unknown', 'level': 'none', 'gaps_contain': ['index 3 is in bounds [0, 2)'], 'obligations': [{'line': 18, 'column': 10, 'what_contains': 'index 3'}]},
    },
    {
        "name": 'seq-quantify-all-true',
        "module": 'seq-quantify.mlir',
        "task": task('all_true#ensure1', 'q.c', 9, 3, function='all_true'),
        "expect": {'kind': 'proved', 'level': 'proved'},
    },
    {
        "name": 'seq-quantify-all-false',
        "module": 'seq-quantify.mlir',
        "task": task('all_false#ensure1', 'q.c', 21, 3, function='all_false'),
        "expect": {'kind': 'violated', 'level': 'none'},
    },
    {
        "name": 'seq-range-fold-sum',
        "module": 'seq-range-sum.mlir',
        "task": task('sum_range#ensure1', 'rng.c', 11, 3, function='sum_range'),
        "expect": {'kind': 'proved', 'level': 'proved'},
    },
    {
        "name": 'seq-index-symbolic',
        "module": 'seq-index-symbolic.mlir',
        "task": task('sym_index#ensure1', 'idx.c', 27, 3, function='sym_index'),
        "expect": {'kind': 'unknown', 'level': 'none', 'gaps_contain': ['the index is within the sequence bounds'], 'obligations': [{'line': 26, 'column': 10, 'what_contains': 'sequence bounds'}]},
    },
    {
        "name": 'seq-range-symbolic',
        "module": 'seq-range-symbolic.mlir',
        "task": task('sym_range#ensure1', 'rng.c', 22, 3, function='sym_range'),
        "expect": {'kind': 'unknown', 'level': 'none', 'gaps_contain': ['symbolic range is not modelled'], 'obligations': [{'line': 20, 'column': 10, 'what_contains': '0 ≤ lo ≤ hi'}]},
    },
    {
        "name": 'literal-subtraction-closed',
        "module": 'literal-subtraction.mlir',
        "task": task('closed_neg#ensure1', 'neg.c', 9, 3, function='closed_neg'),
        "expect": {'kind': 'proved', 'level': 'proved'},
    },
    {
        "name": 'literal-subtraction-witness',
        "module": 'literal-subtraction.mlir',
        "task": task('sym_neg#ensure1', 'neg.c', 17, 3, function='sym_neg'),
        "expect": {'kind': 'violated', 'level': 'none', 'trace_contains': ['x0 = 0', 'predicate false at neg.c:17:3']},
    },
    {
        "name": 'no-normal-exit',
        "module": 'no-normal-exit.mlir',
        "task": task('always_rejects#ensure1', 'ne.c', 6, 3, function='always_rejects'),
        "expect": {'kind': 'violated', 'level': 'none', 'completion_contains': 'no normal exit exists', 'obligations': [{'line': 4, 'column': 3, 'what_contains': 'no normal exit'}]},
    },
    {
        "name": 'no-normal-exit-symbolic',
        "module": 'no-normal-exit-symbolic.mlir',
        "task": task('never_returns#ensure1', 'ne.c', 15, 3, function='never_returns'),
        "expect": {'kind': 'unknown', 'level': 'none', 'completion_contains': 'no input in the searched domain', 'obligations': [{'line': 15, 'column': 3, 'what_contains': 'reachable'}]},
    },
    {
        "name": "summary-hint-used",
        "module": "summary-hint.mlir",
        "task": task("caller#ensure1", "sum.c", 14, 3, function="caller",
                     entry_conditions=["require@12"],
                     theorems=[{"claim_id": "B#ensure1", "function": "B",
                                "precondition": "x > 0",
                                "postcondition": "the result is greater than x"}]),
        "expect": {
            "kind": "proved",
            "level": "proved",
            "premises_contain": ["used theorem B#ensure1"],
        },
    },
    {
        "name": "summary-hint-body-not-needed",
        "module": "summary-hint-opaque.mlir",
        "task": task("caller#ensure1", "sum.c", 14, 3, function="caller",
                     entry_conditions=["require@12"],
                     theorems=[{"claim_id": "B#ensure1", "function": "B",
                                "precondition": "x > 0",
                                "postcondition": "the result is greater than x"}]),
        "expect": {
            "kind": "proved",
            "level": "proved",
            "premises_contain": ["used theorem B#ensure1"],
            "scope_contains": "used theorem B#ensure1",
        },
    },
    {
        "name": "summary-no-hint-yet",
        "module": "summary-hint-opaque.mlir",
        "task": task("caller#ensure1", "sum.c", 14, 3, function="caller",
                     entry_conditions=["require@12"]),
        "expect": {
            "kind": "unknown",
            "level": "none",
            "gaps_contain": ["native.b"],
            "obligations": [{"line": 9, "column": 10,
                             "what_contains": "translation gap"}],
        },
    },
    {
        "name": "summary-inline-fallback",
        "module": "summary-inline-fallback.mlir",
        "task": task("caller#ensure1", "sum.c", 14, 3, function="caller",
                     entry_conditions=["require@12"],
                     theorems=[{"claim_id": "B#ensure1", "function": "B",
                                "precondition": "x > 0",
                                "postcondition": "the result is greater than x"}]),
        "expect": {
            "kind": "proved",
            "level": "proved",
            "premises_contain": ["inlined @B"],
            "assumptions_contain": ["its precondition is not established here"],
        },
    },
    {
        "name": "summary-hint-wrong-function",
        "module": "summary-hint-opaque.mlir",
        "task": task("caller#ensure1", "sum.c", 14, 3, function="caller",
                     entry_conditions=["require@12"],
                     theorems=[{"claim_id": "C#ensure1", "function": "C",
                                "precondition": "x > 0",
                                "postcondition": "the result is greater than x"}]),
        "expect": {
            "kind": "unknown",
            "level": "none",
            "gaps_contain": ["native.b"],
            "assumptions_contain": ["does not call"],
        },
    },
    {
        "name": "summary-hint-disagrees",
        "module": "summary-hint-opaque.mlir",
        "task": task("caller#ensure1", "sum.c", 14, 3, function="caller",
                     entry_conditions=["require@12"],
                     theorems=[{"claim_id": "B#ensure1", "function": "B",
                                "precondition": "x > 0",
                                "postcondition": "some other clause"}]),
        "expect": {
            "kind": "unknown",
            "level": "none",
            "gaps_contain": ["native.b"],
            "assumptions_contain": ["is not a clause of the module's @B"],
        },
    },
    {
        "name": "summary-hint-empty-precondition",
        "module": "summary-hint-empty-precondition.mlir",
        "task": task("A#ensure1", "a.py", 10, 5, function="A",
                     entry_conditions=["require@8"],
                     theorems=[{"claim_id": "D#ensure1", "function": "D",
                                "precondition": "",
                                "postcondition": "result >= 0"}]),
        "expect": {
            "kind": "proved",
            "level": "proved",
            "premises_contain": ["used theorem D#ensure1",
                                 "require@8 — (x0) ≥ ((0 : Int))"],
        },
    },
    {
        "name": "summary-hint-empty-precondition-gap",
        "module": "summary-hint-empty-precondition-gap.mlir",
        "task": task("A#ensure1", "a.py", 10, 5, function="A",
                     theorems=[{"claim_id": "D#ensure1", "function": "D",
                                "precondition": "",
                                "postcondition": "result >= 0"}]),
        "expect": {
            "kind": "unknown",
            "level": "none",
            "obligations": [{"line": 3, "column": 5,
                             "what_contains": "x >= 0"}],
            "assumptions_contain": ["not established here"],
        },
    },
    {
        "name": "probe-counterexample-required",
        "module": "probe-counterexample.mlir",
        "task": task("gate_turns_a_counterexample_into_a_violation#ensure1",
                     "probe.verify.cpp", 7, 3,
                     function="gate_turns_a_counterexample_into_a_violation",
                     entry_conditions=["require@5"]),
        "expect": {
            "kind": "proved",
            "level": "proved",
            "gaps_contain": [],
            "premises_contain": ["require@5"],
        },
    },
    {
        "name": "probe-counterexample-false",
        "module": "probe-counterexample-false.mlir",
        "task": task("gate_turns_a_counterexample_into_a_violation#ensure1",
                     "probe.verify.cpp", 7, 3,
                     function="gate_turns_a_counterexample_into_a_violation",
                     entry_conditions=["require@5"]),
        "expect": {
            "kind": "violated",
            "level": "none",
        },
    },
    {
        "name": "probe-no-require",
        "module": "probe-no-require.mlir",
        "task": task("gate_turns_a_counterexample_into_a_violation#ensure1",
                     "probe.verify.cpp", 6, 3,
                     function="gate_turns_a_counterexample_into_a_violation"),
        "expect": {
            "kind": "violated",
            "level": "none",
        },
    },
    {
        "name": "record-in-defs-scalar-claim",
        "module": "record-in-defs.mlir",
        "task": task("scalar_claim#ensure1", "rec.c", 14, 3,
                     function="scalar_claim"),
        "expect": {"kind": "proved", "level": "proved"},
    },
    {
        "name": "record-in-defs-record-claim",
        "module": "record-in-defs.mlir",
        "task": task("record_claim#ensure1", "rec.c", 21, 3,
                     function="record_claim"),
        "expect": {"kind": "proved", "level": "proved"},
    },
    {
        "name": 'any-empty-refuted-edge',
        "module": 'any-empty.mlir',
        "task": task('any_empty#ensure1', 'any.c', 18, 3, function='any_empty', entry_conditions=[]),
        "expect": {'kind': 'proved', 'level': 'proved', 'paths': {'count': 0}},
    },
    {
        "name": 'any-exit-edge-required',
        "module": 'any-paths.mlir',
        "task": task('any_exit#ensure1', 'any.c', 32, 3, function='any_exit', entry_conditions=['require@30']),
        "expect": {'kind': 'proved', 'level': 'proved', 'premises_contain': ['require@30', '.any']},
    },
    {
        "name": 'any-continue-complement-required',
        "module": 'any-paths.mlir',
        "task": task('any_continue#ensure1', 'any.c', 42, 3, function='any_continue', entry_conditions=['require@40']),
        "expect": {'kind': 'proved', 'level': 'proved', 'premises_contain': ['require@40', '¬ (']},
    },
    {
        "name": 'any-open-unknown-gap',
        "module": 'any-paths.mlir',
        "task": task('any_open#ensure1', 'any.c', 52, 3, function='any_open', entry_conditions=[]),
        "expect": {'kind': 'unknown', 'level': 'none', 'gaps_contain': ['native.risky']},
    },
    {
        "name": 'fold-induct-proved',
        "module": 'seq-fold-induct.mlir',
        "task": task('weakest_induct#ensure1', 'ind.c', 13, 3, function='weakest_induct', entry_conditions=[]),
        "expect": {'kind': 'proved', 'level': 'proved', 'premises_contain': ['inductive over d']},
    },
    {
        "name": 'fold-not-inductive-unknown',
        "module": 'seq-fold-induct.mlir',
        "task": task('not_inductive#ensure1', 'ind.c', 38, 3, function='not_inductive', entry_conditions=[]),
        "expect": {'kind': 'unknown', 'level': 'none', 'gaps_contain': ['not inductive for this fold'], 'proof_present': False},
    },
    {
        "name": 'fold-wrong-claim-violated',
        "module": 'seq-fold-induct.mlir',
        "task": task('wrong_claim#ensure1', 'ind.c', 52, 3, function='wrong_claim', entry_conditions=[]),
        "expect": {'kind': 'violated', 'level': 'none'},
    },
    {
        "name": "observation-not-found",
        "module": "int-add-math.mlir",
        "task": task("f#ensure-missing", "nowhere.c", 99, 1, function="f"),
        "expect": {"kind": "tool_error", "level": "none"},
    },
]


class Failure(Exception):
    pass


def check(condition, message):
    if not condition:
        raise Failure(message)


def obligation_has(result, expected):
    for obligation in result.get("obligations", []):
        locations = obligation.get("locations", [])
        if not locations:
            continue
        where = locations[0]
        if expected.get("line") is not None and where["start"]["line"] != expected["line"]:
            continue
        if expected.get("column") is not None and where["start"]["column"] != expected["column"]:
            continue
        if "what_contains" in expected and expected["what_contains"] not in obligation.get("what", ""):
            continue
        return True
    return False


def run_case(tool, workroot, case, lean_path):
    directory = tempfile.mkdtemp(prefix="vv-lean-", dir=workroot)
    module = os.path.join(CASES, case["module"])
    task_path = os.path.join(directory, "task.json")
    result_path = os.path.join(directory, "result.json")
    with open(task_path, "w") as handle:
        json.dump(case["task"], handle, indent=2)

    command = [tool, task_path, module, result_path, "--workdir", directory,
               "--print-lean", os.path.join(directory, "printed.lean")]
    if lean_path:
        command += ["--lean", lean_path]
    try:
        completed = subprocess.run(command, capture_output=True, text=True,
                                   timeout=180)
    except subprocess.TimeoutExpired:
        raise Failure("backend did not terminate within 180s")
    if completed.returncode != 0:
        raise Failure("backend exited with %d: %s" %
                      (completed.returncode, completed.stderr.strip()))
    check(os.path.exists(result_path), "backend wrote no result file")
    with open(result_path) as handle:
        return json.load(handle), directory


def verify(case, result, directory):
    expect = case["expect"]
    kind = result["kind"]
    level = result["level"]

    check(kind == expect["kind"],
          "kind %r, expected %r (completion: %s)" %
          (kind, expect["kind"], result.get("completion", "")))
    if "level" in expect:
        check(level == expect["level"],
              "level %r, expected %r" % (level, expect["level"]))

    # The global safety invariants, checked on every case.
    if kind == "proved":
        check(level == "proved", "kind proved must carry level proved")
        proof = result.get("proof") or {}
        check(proof.get("theorem"), "a proved result must name the theorem")
        axioms = set(proof.get("axioms", []))
        check(axioms <= ALLOWED_AXIOMS,
              "proved with a disallowed axiom: %r" % (axioms - ALLOWED_AXIOMS))
        check("sorryAx" not in axioms, "proved via sorryAx")
        # The kernel log must show the theorem was checked, and the proof
        # artifact must exist.
        logs = [a["path"] for a in result.get("artifacts", [])
                if a.get("role") == "lean-log"]
        check(logs, "proved result has no kernel log artifact")
        with open(os.path.join(directory, logs[0])) as handle:
            text = handle.read()
        check("depends on axioms" in text or "does not depend on any axioms" in text,
              "kernel log does not report the theorem's axioms")
    else:
        check(level != "proved", "a non-proved kind must not claim level proved")

    if expect.get("obligations"):
        for wanted in expect["obligations"]:
            check(obligation_has(result, wanted),
                  "missing obligation %r in %r" % (wanted, result.get("obligations")))

    for needle in expect.get("gaps_contain", []):
        joined = " | ".join(result.get("coverage_gaps", []))
        check(needle in joined,
              "coverage gaps %r do not contain %r" % (joined, needle))

    for needle in expect.get("premises_contain", []):
        joined = " | ".join((result.get("proof") or {}).get("premises", []))
        check(needle in joined,
              "premises %r do not contain %r" % (joined, needle))

    for needle in expect.get("assumptions_contain", []):
        joined = " | ".join(result.get("assumptions", []))
        check(needle in joined,
              "assumptions %r do not contain %r" % (joined, needle))

    if "theorem_contains" in expect:
        proof = result.get("proof") or {}
        check(expect["theorem_contains"] in proof.get("theorem", ""),
              "theorem %r does not contain %r" %
              (proof.get("theorem"), expect["theorem_contains"]))

    if "scope_contains" in expect:
        check(expect["scope_contains"] in result.get("scope", ""),
              "scope %r does not contain %r" %
              (result.get("scope"), expect["scope_contains"]))

    for needle in expect.get("trace_contains", []):
        trace = " | ".join((result.get("exploration") or {}).get("trace", []))
        check(needle in trace, "trace %r does not contain %r" % (trace, needle))

    if "paths" in expect:
        want = expect["paths"]
        got = result.get("paths", [])
        check(len(got) == want["count"],
              "path count %d, expected %d" % (len(got), want["count"]))
        if "verdicts" in want:
            seen = [entry["verdict"] for entry in got]
            check(seen == want["verdicts"],
                  "path verdicts %r, expected %r" % (seen, want["verdicts"]))
        if "callees" in want:
            chains = [entry["callees"] for entry in got]
            check(chains == want["callees"],
                  "callee chains %r, expected %r" % (chains, want["callees"]))
    if "completion_contains" in expect:
        check(expect["completion_contains"] in result.get("completion", ""),
              "completion %r does not contain %r" %
              (result.get("completion", ""), expect["completion_contains"]))

    if "proof_present" in expect:
        present = "proof" in result and result["proof"] is not None
        check(present == expect["proof_present"],
              "proof presence %r, expected %r" % (present, expect["proof_present"]))

    for artifact in result.get("artifacts", []):
        path = os.path.join(directory, artifact["path"])
        check(os.path.exists(path), "artifact %s missing" % path)
        check(artifact["digest"], "artifact %s has no digest" % artifact["path"])

    if kind != "tool_error":
        check(not result.get("errors"), "unexpected errors: %r" % result["errors"])


def run_sorry_gate(tool, workroot, lean_path):
    """The axiom gate must reject a real `sorry` and a real failed proof."""
    checks = []
    for name, source in [
        ("sorry",
         "set_option autoImplicit false\n"
         "theorem vv_gate_sorry : (1 : Int) + 1 > 2 := by sorry\n"
         "#print axioms vv_gate_sorry\n"),
        ("failing",
         "set_option autoImplicit false\n"
         "theorem vv_gate_failing : (1 : Int) + 1 > 3 := by omega\n"
         "#print axioms vv_gate_failing\n"),
    ]:
        directory = tempfile.mkdtemp(prefix="vv-gate-", dir=workroot)
        source_path = os.path.join(directory, name + ".lean")
        with open(source_path, "w") as handle:
            handle.write(source)
        completed = subprocess.run([lean_path, source_path],
                                   capture_output=True, text=True)
        log_path = os.path.join(directory, name + ".log")
        with open(log_path, "w") as handle:
            handle.write(completed.stdout + completed.stderr)
        diagnosed = subprocess.run([tool, "--diagnose-log", log_path],
                                   capture_output=True, text=True)
        check(diagnosed.returncode == 0,
              "diagnose-log failed: %s" % diagnosed.stderr)
        decision = json.loads(diagnosed.stdout)
        axioms = decision["axioms"].get("vv_gate_" + name, {})
        check(axioms.get("allowed") is False,
              "the gate accepted a %s proof: %r" % (name, decision))
        checks.append(name)

    # The gate must not be vacuous: a clean kernel acceptance is allowed.
    directory = tempfile.mkdtemp(prefix="vv-gate-", dir=workroot)
    source_path = os.path.join(directory, "clean.lean")
    with open(source_path, "w") as handle:
        handle.write("set_option autoImplicit false\n"
                     "theorem vv_gate_clean : (1 : Int) + 1 > 1 := by omega\n"
                     "#print axioms vv_gate_clean\n")
    completed = subprocess.run([lean_path, source_path],
                               capture_output=True, text=True)
    log_path = os.path.join(directory, "clean.log")
    with open(log_path, "w") as handle:
        handle.write(completed.stdout + completed.stderr)
    diagnosed = subprocess.run([tool, "--diagnose-log", log_path],
                               capture_output=True, text=True)
    check(diagnosed.returncode == 0, "diagnose-log failed for the clean log")
    decision = json.loads(diagnosed.stdout)
    check(decision["axioms"].get("vv_gate_clean", {}).get("allowed") is True,
          "the gate rejected a clean proof: %r" % decision)
    checks.append("clean-accepted")
    return checks


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--tool", required=True)
    parser.add_argument("--lean", default="")
    parser.add_argument("--filter", default="")
    args = parser.parse_args()

    lean_path = args.lean or os.environ.get("VV_LEAN", "") or shutil.which("lean") or ""
    if not lean_path:
        print("run_cases: cannot find lean; pass --lean or set VV_LEAN")
        return 2

    failures = 0
    passed = 0
    with tempfile.TemporaryDirectory(prefix="vv-lean-cases-") as workroot:
        for case in CASES_LIST:
            if args.filter and args.filter not in case["name"]:
                continue
            try:
                result, directory = run_case(args.tool, workroot, case, lean_path)
                verify(case, result, directory)
                print("PASS %-26s kind=%-9s level=%s" %
                      (case["name"], result["kind"], result["level"]))
                passed += 1
            except Failure as failure:
                failures += 1
                print("FAIL %-26s %s" % (case["name"], failure))
            except Exception as error:  # noqa: BLE001 - report, never abort the run
                failures += 1
                print("FAIL %-26s unexpected: %r" % (case["name"], error))

        try:
            ran = run_sorry_gate(args.tool, workroot, lean_path)
            print("PASS %-26s rejected %s" % ("axiom-gate", ", ".join(ran)))
            passed += 1
        except Failure as failure:
            failures += 1
            print("FAIL %-26s %s" % ("axiom-gate", failure))

    print("\n%d passed, %d failed" % (passed, failures))
    return 0 if failures == 0 else 1


if __name__ == "__main__":
    sys.exit(main())

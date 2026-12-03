"""Extraction tests: golden modules, the supported slice, and explicit gaps.

Every test also runs the C++ driver on the produced module: an extraction that
does not parse and verify is not a result, so the module is part of the
assertion, not just a debugging aid.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

import _support as support

LEDGER = "tests/python/fixtures/ledger/withdraw.verify.py"
SCALAR = "examples/properties/python/scalar.verify.py"
SUBSET = "tests/python/fixtures/constructs/subset.verify.py"
UNSUPPORTED = "tests/python/fixtures/unsupported/unsupported.verify.py"
ENSURES = "tests/python/fixtures/ensures/ensures.verify.py"
TYPES = "tests/python/fixtures/typing/types.verify.py"
ORDER = "tests/python/fixtures/order/order.verify.py"


#===-----------------------------------------------------------------------===#
# Golden output
#===-----------------------------------------------------------------------===#


def test_withdraw_golden_matches_and_verifies():
    """DESIGN §4.1 withdraw: record type, require, two independent ensures."""
    extraction = support.extract(LEDGER)
    assert extraction.module_text == support.golden("withdraw.mlir")
    assert extraction.gaps == []
    support.assert_driver_accepts(extraction.module_text)

    text = extraction.module_text
    assert "func.func @withdraw_spec" in text
    assert "func.func @withdraw" in text
    # The Account dataclass becomes one inline record schema.
    assert "!vv.record<balance: !vv.int, status: !vv.string>" in text
    # One require per call, one ensure per call: the prefix ends at each op.
    assert text.count("vv.require ") == 2
    assert text.count("vv.ensure ") == 2
    # Chained comparison 0 <= amount <= balance keeps the short circuit.
    assert "scf.if" in text and 'predicate = "sle"' in text
    # The production function is lowered too, not inlined or dropped.
    assert "vv.construct" in text and "vv.field" in text


def test_scalar_example_golden_matches_and_verifies():
    """examples/properties/python/scalar.verify.py, snapshot and two ensures."""
    extraction = support.extract(SCALAR)
    assert extraction.module_text == support.golden("scalar.mlir")
    assert extraction.gaps == []
    support.assert_driver_accepts(extraction.module_text)

    text = extraction.module_text
    assert text.count("vv.require ") == 1
    assert text.count("vv.snapshot ") == 1
    assert text.count("vv.old ") == 1
    ensures = support.ensure_locations(text)
    assert len(ensures) == 2
    assert len(set(ensures)) == 2, "each ensure needs its own source position"
    assert "vv.call @inc" in text
    assert "func.func @inc" in text
    assert "vv.add" in text


def test_ensures_golden_and_distinct_locations():
    """Consecutive `v.ensure` are separate targets, even on one line."""
    extraction = support.extract(ENSURES)
    assert extraction.module_text == support.golden("ensures.mlir")
    support.assert_driver_accepts(extraction.module_text)

    locations = support.ensure_locations(extraction.module_text)
    assert len(locations) == 3
    assert len(set(locations)) == 3
    # The third ensure shares a line with the second but not its column.
    assert locations[1].endswith(":9:5)")
    assert locations[2].endswith(":9:31)")


#===-----------------------------------------------------------------------===#
# Supported subset
#===-----------------------------------------------------------------------===#


def test_supported_subset_lowers_to_dialect_ops():
    extraction = support.extract(SUBSET)
    text = extraction.module_text
    support.assert_driver_accepts(text)

    mnemonics = support.op_mnemonics(text)
    required = {
        "vv.int.const",
        "vv.string.const",
        "vv.add",
        "vv.sub",
        "vv.mul",
        "vv.div",
        "vv.rem",
        "vv.cmp",
        "vv.call",
        "vv.opaque_call",
        "vv.field",
        "vv.len",
        "vv.index",
        "vv.range",
        "vv.quantify",
        "vv.require",
        "vv.ensure",
        "arith.constant",
        "scf.if",
    }
    missing = required - mnemonics
    assert not missing, f"supported constructs without an op: {sorted(missing)}"

    # Predicates are keywords, and every comparison names its operand types.
    assert 'predicate = "eq"' in text
    assert 'predicate = "sle"' in text
    assert 'predicate = "ne"' in text
    # Conditional expressions and short-circuit boolean operators are regions,
    # so the untaken branch cannot be executed by accident.  `not` is a
    # comparison against false rather than `arith.xori`, which the model
    # backend does not interpret.
    assert text.count("scf.if") >= 3
    assert "arith.xori" not in text
    assert "arith.constant false" in text
    # `all(...)` over a sequence and over a nested `range(...)` both quantify.
    assert text.count("vv.quantify") >= 2
    assert 'kind = "all"' in text
    assert 'binder = "i"' in text
    # Every operation carries a source location.
    for line in support.op_lines(text):
        assert " loc(" in line, line


def test_opaque_call_for_unanalysed_implementation():
    """A call whose implementation is not in the slice is opaque, not a gap."""
    extraction = support.extract(SUBSET)
    text = extraction.module_text
    assert 'vv.opaque_call "builtins.pow"' in text
    # `pow` is modelled as an opaque call, so no gap is recorded for the call.
    assert not any(gap.what == "call of pow" for gap in extraction.gaps)


def test_type_mapping_from_annotations():
    extraction = support.extract(TYPES)
    support.assert_driver_accepts(extraction.module_text)
    header = extraction.module_text
    assert "!vv.record<balance: !vv.int, owner: !vv.string>" in header
    assert "!vv.seq<!vv.record<id: !vv.string>>" in header
    assert "!vv.map<!vv.string, !vv.int>" in header
    assert "!vv.set<!vv.string>" in header
    assert "!vv.record<account: !vv.record<balance: !vv.int, owner: !vv.string>, tags: !vv.seq<!vv.string>>" in header
    assert ": i1" in header
    assert ": !vv.string" in header
    assert ": !vv.int" in header
    assert ": !vv.unknown" in header  # unannotated parameter
    assert any("'mystery'" in gap.what for gap in extraction.gaps), (
        "an unannotated parameter must be a recorded type gap, not a silent unknown"
    )


def test_evaluation_order_is_source_order():
    """SSA order is evaluation order: len(left), then len(right), then call."""
    extraction = support.extract(ORDER)
    text = extraction.module_text
    support.assert_driver_accepts(text)
    first = text.index("vv.len %arg0")
    second = text.index("vv.len %arg1")
    call = text.index("vv.call @pair")
    assert first < second < call


#===-----------------------------------------------------------------------===#
# Gaps
#===-----------------------------------------------------------------------===#


def test_unsupported_constructs_are_explicit():
    extraction = support.extract(UNSUPPORTED)
    text = extraction.module_text
    support.assert_driver_accepts(text)

    what = {gap.what for gap in extraction.gaps}
    # A loop over a sequence with one carried value is a fold now; the loops
    # that remain gaps say why they are not folds.
    assert any(what_.startswith("for statement is not a fold") for what_ in what)
    assert "vv.fold" in text
    assert "list comprehension" in what
    # `if ...: return a` / `return b` at the end of a function is one returning
    # expression now, so `sign` lowers without a gap and keeps its branch.
    assert "return inside a conditional branch" not in what
    sign = text.split("func.func @sign(", 1)[1].split("\n  func.func ", 1)[0]
    assert "vv.unsupported" not in sign
    assert "scf.if" in sign

    # Every gap also appears as a vv.unsupported op at exactly that position,
    # so a claim whose prefix runs through it cannot look proved.
    unsupported_lines = [line for line in text.splitlines() if "vv.unsupported" in line]
    assert len(unsupported_lines) >= len(extraction.gaps)
    for gap in extraction.gaps:
        marker = f'"{gap.loc.file}":{gap.loc.line}:{gap.loc.column}'
        matches = [line for line in unsupported_lines if marker in line]
        assert matches, f"gap without a vv.unsupported op: {gap.what} at {marker}"


def test_gap_is_not_silent_omission():
    """The unsupported statement keeps a placeholder result and its location."""
    extraction = support.extract(UNSUPPORTED)
    text = extraction.module_text
    for mnemonic in ("vv.unsupported", "vv.ensure"):
        assert mnemonic in text
    # Nothing outside the slice disappears: the property still has its ensure.
    assert "vv.ensure" in text
    # The production function is still in the module with a typed signature.
    assert "func.func @sum_loop(%arg0: !vv.seq<!vv.int>) -> !vv.int" in text


#===-----------------------------------------------------------------------===#
# Every example in the repository
#===-----------------------------------------------------------------------===#


def test_examples_round_trip_through_driver():
    verify_files = sorted(support.EXAMPLES.glob("*.verify.py"))
    assert verify_files, "expected example verification files"
    for path in verify_files:
        relative = path.relative_to(support.REPO)
        extraction = support.extract(relative)
        support.assert_driver_accepts(extraction.module_text)
        assert extraction.properties, f"{relative} has no properties"


#===-----------------------------------------------------------------------===#
# CLI
#===-----------------------------------------------------------------------===#


def _cli(*arguments: str) -> subprocess.CompletedProcess:
    environment = dict(os.environ)
    environment["PYTHONPATH"] = str(support.FRONTEND)
    return subprocess.run(
        [sys.executable, "-m", "veryveri_frontend", *arguments],
        capture_output=True,
        text=True,
        env=environment,
        cwd=support.REPO,
    )


def test_cli_extract_writes_module_report_and_checks():
    with tempfile.TemporaryDirectory() as directory:
        module = Path(directory) / "out.mlir"
        report = Path(directory) / "report.json"
        completed = _cli(
            "extract",
            LEDGER,
            "-o",
            str(module),
            "--report",
            str(report),
            "--check",
        )
        assert completed.returncode == 0, completed.stderr
        assert module.read_text(encoding="utf-8") == support.golden("withdraw.mlir")
        payload = json.loads(report.read_text(encoding="utf-8"))
        assert payload["properties"][0]["name"] == "withdraw_spec"
        assert payload["properties"][0]["label"].startswith("withdraw preserves")
        assert payload["gaps"] == []
        assert payload["command"] == "extract --check"


def test_cli_propagates_driver_failure():
    completed = _cli("extract", LEDGER, "--check", "--driver", "/bin/false")
    assert completed.returncode == 1


def test_cli_reports_extraction_errors():
    completed = _cli("extract", "does/not/exist.verify.py")
    assert completed.returncode == 2
    assert "cannot read" in completed.stderr


def test_cli_stdout_mode_prints_module():
    completed = _cli("extract", SCALAR)
    assert completed.returncode == 0
    assert completed.stdout.startswith("module {")


#===-----------------------------------------------------------------------===#
# Robustness and reporting
#===-----------------------------------------------------------------------===#


def test_extraction_is_deterministic():
    first = support.extract(SUBSET)
    second = support.extract(SUBSET)
    assert first.module_text == second.module_text
    assert [gap.as_json() for gap in first.gaps] == [gap.as_json() for gap in second.gaps]


def _extract_sources(directory: Path, files: dict[str, str], verify_name: str):
    for name, content in files.items():
        (directory / name).write_text(content, encoding="utf-8")
    return support.extract(directory / verify_name)


def test_empty_verification_file_extracts_to_empty_module():
    with tempfile.TemporaryDirectory() as raw:
        directory = Path(raw)
        extraction = _extract_sources(directory, {"empty.verify.py": '"""nothing here yet"""\n'}, "empty.verify.py")
        assert extraction.properties == []
        assert extraction.gaps == []
        support.assert_driver_accepts(extraction.module_text)


def test_unicode_literals_and_labels_survive_round_trip():
    with tempfile.TemporaryDirectory() as raw:
        directory = Path(raw)
        extraction = _extract_sources(
            directory,
            {
                "unicode.verify.py": (
                    "from veryveri import v\n\n\n"
                    '@v.property("中文性质 ✓")\n'
                    "def unicode_spec(text: str):\n"
                    '    v.ensure(text != "启用✓")\n'
                )
            },
            "unicode.verify.py",
        )
        assert extraction.properties[0].label == "中文性质 ✓"
        support.assert_driver_accepts(extraction.module_text)
        # Non-ASCII is escaped in MLIR string literals, not emitted raw.
        assert "\\E5" in extraction.module_text


def test_non_boolean_condition_becomes_a_gap():
    with tempfile.TemporaryDirectory() as raw:
        directory = Path(raw)
        extraction = _extract_sources(
            directory,
            {
                "cond.verify.py": (
                    "from veryveri import v\n\n\n"
                    '@v.property("conditions must be booleans")\n'
                    "def cond_spec(value: int):\n"
                    "    v.require(value)\n"
                )
            },
            "cond.verify.py",
        )
        support.assert_driver_accepts(extraction.module_text)
        assert any("used as a boolean" in gap.what for gap in extraction.gaps)
        assert "vv.unsupported" in extraction.module_text
        # The require still exists, with an explicit gap predicate.
        assert "vv.require " in extraction.module_text


def test_property_level_unsupported_statement_is_attributed():
    extraction = support.extract(UNSUPPORTED)
    support.assert_driver_accepts(extraction.module_text)
    property_gaps = extraction.gaps_for("gap_spec")
    # The `if` lowers to a region now; the loop in the property is still a gap,
    # and it is attributed to the property.
    loop_gaps = [gap for gap in property_gaps if gap.what.startswith("for statement is not a fold")]
    assert loop_gaps and "an effect" in loop_gaps[0].what
    assert not any(gap.what == "if statement" for gap in property_gaps)
    # The ensure inside the `if` branch is emitted in that region; the ensure
    # inside the unmodelled loop is not silently claimed.
    assert extraction.module_text.count("vv.ensure ") == 2
    assert "scf.if" in extraction.module_text
    payload = extraction.as_json()
    assert payload["properties"][0]["gaps"]
    assert any(gap["owner"] == "gap_spec" for gap in payload["gaps"])


def test_ensure_exit_kinds_and_nested_old():
    """`on=` and `on_reject` reach the IR; `v.old(v.snapshot(x))` stays typed."""
    with tempfile.TemporaryDirectory() as raw:
        directory = Path(raw)
        extraction = _extract_sources(
            directory,
            {
                "exit.verify.py": (
                    "from veryveri import v\n\n\n"
                    '@v.property("exit kinds and nested old")\n'
                    "def exit_spec(account: int, amount: int):\n"
                    "    before = v.snapshot(account)\n"
                    "    v.require(amount >= 0, on_reject=True)\n"
                    "    result = account - amount\n"
                    '    v.ensure(v.old(before) == account, on="reject")\n'
                    '    v.ensure(result >= 0, on="exit")\n'
                )
            },
            "exit.verify.py",
        )
        support.assert_driver_accepts(extraction.module_text)
        text = extraction.module_text
        assert "{on_reject}" in text
        assert '{on = "reject"}' in text
        assert '{on = "exit"}' in text
        assert "vv.snapshot " in text and "vv.old " in text

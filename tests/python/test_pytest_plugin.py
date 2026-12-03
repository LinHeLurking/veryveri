"""pytest plugin tests: verdict mapping, failing messages, and isolation.

Two layers:

* a unit layer that feeds canned claim reports through the protocol parser, so
  the pass/fail table is tested without pytest or a driver;
* an end-to-end layer that runs a real ``pytest`` subprocess with a fake
  verification driver, because the interesting behaviour (collect without
  importing, one item per property, ordinary tests unaffected) only exists in
  a live pytest session.
"""

from __future__ import annotations

import os
import subprocess
import sys
import tempfile
from pathlib import Path

import _support as support

from veryveri_frontend import protocol

def _needs_pytest(function):
    """Mark an end-to-end test; ``run_all.py`` skips it without pytest."""
    function.requires_pytest = True
    return function


#===-----------------------------------------------------------------------===#
# Unit layer: the design's verdict table
#===-----------------------------------------------------------------------===#


def _claim(name: str, result: str, **extra) -> dict:
    claim = {
        "claim_id": f"{name}#ensure1",
        "policy_result": result,
        "file": "ledger.py",
        "line": 12,
        "column": 5,
        "target_level": "bounded_proved",
        "effective_level": "proved",
        "scope": "all inputs",
        "counterexample": "",
        "obligations": [],
        "coverage_gaps": [],
    }
    claim.update(extra)
    return claim


def test_passing_results_map_to_pass():
    payload = {"schema": "veryveri.report", "claims": [
        _claim("satisfied_spec", "satisfied"),
        _claim("downgrade_spec", "accepted_with_downgrade"),
        _claim("unsafe_spec", "unsafe"),
    ]}
    verdicts = protocol.parse_report(payload, ["satisfied_spec", "downgrade_spec", "unsafe_spec"])
    assert verdicts["satisfied_spec"].passed
    assert verdicts["downgrade_spec"].passed
    assert verdicts["unsafe_spec"].passed


def test_failing_results_map_to_fail():
    """unknown, violated, incomplete and tool errors are test failures."""
    for result in ("unknown", "violated", "incomplete", "tool_error"):
        payload = {"claims": [_claim("spec", result)]}
        verdict = protocol.parse_report(payload, ["spec"])["spec"]
        assert not verdict.passed, result


def test_worst_claim_decides_one_property():
    payload = {"claims": [
        _claim("spec", "satisfied"),
        _claim("spec", "violated", counterexample="amount = -1"),
    ]}
    verdict = protocol.parse_report(payload, ["spec"])["spec"]
    assert not verdict.passed
    assert verdict.result == "violated"
    assert "amount = -1" in verdict.describe()


def test_failure_message_carries_condition_and_location():
    payload = {"claims": [
        _claim(
            "withdraw_spec",
            "violated",
            file="ledger.py",
            line=12,
            column=5,
            counterexample="account.balance = 0, amount = 1",
            obligations=["result.balance == account.balance - amount"],
            coverage_gaps=["native call"],
        )
    ]}
    verdict = protocol.parse_report(payload, ["withdraw_spec"])["withdraw_spec"]
    described = verdict.describe()
    assert "account.balance = 0" in described
    assert "result.balance == account.balance - amount" in described
    assert "ledger.py:12:5" in described
    assert "native call" in described


def test_unrecognised_result_is_not_a_pass():
    payload = {"claims": [_claim("spec", "something-new")]}
    verdict = protocol.parse_report(payload, ["spec"])["spec"]
    assert not verdict.passed


def test_alternative_json_shapes_are_accepted():
    """A minimal driver can return a mapping or a list of results."""
    mapping = protocol.parse_payload({"spec": "satisfied"})
    assert mapping["spec"].passed
    listing = protocol.parse_payload([{"name": "spec", "result": "violated"}])
    assert not listing["spec"].passed


#===-----------------------------------------------------------------------===#
# End-to-end layer
#===-----------------------------------------------------------------------===#

FAKE_DRIVER = '''#!/usr/bin/env python3
"""Fake core driver: writes one claim per property from the module text."""
import json
import pathlib
import re
import sys

module = pathlib.Path(sys.argv[1])
report_dir = pathlib.Path(sys.argv[sys.argv.index("--out") + 1])
report_dir.mkdir(parents=True, exist_ok=True)
text = module.read_text()
# One claim per property with an observation point, like the native driver:
# a property without `vv.ensure` produces no claim at all.
blocks = re.split(r"func\\.func @", text)[1:]
names = []
for block in blocks:
    name = re.match(r"(\\w+)", block).group(1)
    header = block.splitlines()[0]
    if "vv.property" in header and "vv.ensure" in block:
        names.append(name)

PASSING = {"satisfied", "accepted_with_downgrade", "unsafe"}
claims = []
for name in names:
    if "violated" in name:
        result, counterexample, condition = "violated", "x == 0", "x > 0"
    elif "broken" in name:
        result, counterexample, condition = "tool_error", "", ""
    elif "unknown" in name:
        result, counterexample, condition = "unknown", "", "x > 0"
    elif "downgrade" in name:
        result, counterexample, condition = "accepted_with_downgrade", "", ""
    else:
        result, counterexample, condition = "satisfied", "", ""
    claims.append({
        "claim_id": name + "#ensure1",
        "policy_result": result,
        "file": "fake_source.py",
        "line": 7,
        "column": 5,
        "target_level": "proved",
        "effective_level": "proved" if result in PASSING else "none",
        "scope": "all inputs",
        "counterexample": counterexample,
        "obligations": [condition] if condition else [],
        "coverage_gaps": [],
    })

failed = [c for c in claims if c["policy_result"] not in PASSING]
(report_dir / "report.json").write_text(json.dumps({"schema": "veryveri.report", "claims": claims}))
for claim in claims:
    status = "PASS" if claim["policy_result"] in PASSING else "FAIL"
    print(status, claim["claim_id"], claim["policy_result"], file=sys.stderr)
sys.exit(0 if not failed else 1)
'''

VERIFY_FILE = '''"""Verification file: must be collected statically, never imported."""
from veryveri import v

raise RuntimeError("a *.verify.py file must never be imported")


@v.property("passes when the checker says satisfied")
def satisfied_spec(value: int):
    v.ensure(value >= 0)


@v.property("fails with a counterexample")
def violated_spec(value: int):
    v.ensure(value > 0)


@v.property("fails when the checker is unsure")
def unknown_spec(value: int):
    v.ensure(value > 0)


@v.property("fails when the checker did not run")
def broken_spec(value: int):
    v.ensure(value >= 0)


@v.property("passes with a downgrade")
def downgrade_spec(value: int):
    v.ensure(value >= 0)


@v.property("has no observation point at all")
def no_claim_spec(value: int):
    v.require(value >= 0)
'''

PLAIN_TEST = """def test_plain():
    assert 1 + 1 == 2
"""


def _project(directory: Path) -> tuple[Path, Path]:
    verify_file = directory / "check_props.verify.py"
    verify_file.write_text(VERIFY_FILE, encoding="utf-8")
    (directory / "test_plain.py").write_text(PLAIN_TEST, encoding="utf-8")
    fake = directory / "fake_verify.py"
    fake.write_text(FAKE_DRIVER, encoding="utf-8")
    return verify_file, fake


def _pytest(directory: Path, arguments: list[str], verify_command: str | None):
    environment = dict(os.environ)
    environment["PYTHONPATH"] = str(support.FRONTEND)
    if verify_command is None:
        environment.pop("VERYVERI_VERIFY", None)
    else:
        environment["VERYVERI_VERIFY"] = verify_command
    return subprocess.run(
        [
            sys.executable,
            "-m",
            "pytest",
            *arguments,
            *support.plugin_arguments(),
            "-v",
        ],
        capture_output=True,
        text=True,
        cwd=directory,
        env=environment,
        timeout=180,
    )


@_needs_pytest
def test_plugin_reports_each_property_and_leaves_ordinary_tests_alone():
    with tempfile.TemporaryDirectory() as raw:
        directory = Path(raw)
        verify_file, fake = _project(directory)
        completed = _pytest(
            directory,
            [str(verify_file), str(directory / "test_plain.py")],
            f"{sys.executable} {fake}",
        )
        output = completed.stdout + completed.stderr
        assert completed.returncode != 0

        # One pytest item per property, with the verdict from the core.
        assert "check_props.verify.py::satisfied_spec PASSED" in output
        assert "check_props.verify.py::downgrade_spec PASSED" in output
        assert "check_props.verify.py::violated_spec FAILED" in output
        assert "check_props.verify.py::unknown_spec FAILED" in output
        assert "check_props.verify.py::broken_spec FAILED" in output
        # A property with no ensure has no claim: it is not collected as an
        # item, and the run says so instead of failing a test for it.
        assert "no_claim_spec FAILED" not in output
        assert "no_claim_spec PASSED" not in output
        assert "declares no v.ensure" in output

        # The failure explains the condition, the counterexample and the place.
        assert "counterexample: x == 0" in output
        assert "remaining obligations: x > 0" in output
        assert "fake_source.py:7:5" in output

        # Static collection: the module-level raise never ran.
        assert "must never be imported" not in output
        assert "RuntimeError" not in output

        # Ordinary pytest tests in the same run are untouched.
        assert "test_plain.py::test_plain PASSED" in output


@_needs_pytest
def test_plugin_fails_cleanly_when_driver_is_absent():
    with tempfile.TemporaryDirectory() as raw:
        directory = Path(raw)
        verify_file, _ = _project(directory)
        completed = _pytest(
            directory,
            [str(verify_file), str(directory / "test_plain.py")],
            "/nonexistent/veryveri-verify",
        )
        output = completed.stdout + completed.stderr
        assert completed.returncode != 0
        assert "core driver not found" in output
        assert "VERYVERI_VERIFY" in output
        # It is a test failure, not a crash inside the plugin.
        assert "FileNotFoundError" not in output
        # Ordinary tests still run and pass.
        assert "test_plain.py::test_plain PASSED" in output


@_needs_pytest
def test_plugin_collects_directory_scans():
    """Running `pytest <dir>` finds *.verify.py without being named."""
    with tempfile.TemporaryDirectory() as raw:
        directory = Path(raw)
        _, fake = _project(directory)
        completed = _pytest(directory, ["."], f"{sys.executable} {fake}")
        output = completed.stdout + completed.stderr
        assert "check_props.verify.py::satisfied_spec PASSED" in output
        assert "test_plain.py::test_plain PASSED" in output


@_needs_pytest
def test_plugin_reports_extraction_errors_as_failures():
    with tempfile.TemporaryDirectory() as raw:
        directory = Path(raw)
        broken = directory / "broken.verify.py"
        broken.write_text("this is not python(\n", encoding="utf-8")
        completed = _pytest(directory, [str(broken)], None)
        output = completed.stdout + completed.stderr
        assert completed.returncode != 0
        assert "could not extract" in output


@_needs_pytest
def test_file_with_only_claim_less_properties_is_skipped_not_failed():
    """No claim, no test: the file is skipped with the reason at collection."""
    with tempfile.TemporaryDirectory() as raw:
        directory = Path(raw)
        verify_file = directory / "empty_spec.verify.py"
        verify_file.write_text(
            '''from veryveri import v


@v.property("checks nothing")
def nothing_spec(value: int):
    v.require(value >= 0)
''',
            encoding="utf-8",
        )
        completed = _pytest(directory, [str(verify_file)], None)
        output = completed.stdout + completed.stderr
        # A file whose only properties have no claim collects no item: pytest
        # reports "1 skipped" and its "nothing was collected" status (5), which
        # is not a failure.  Nothing failed and no test item was invented.
        assert completed.returncode in (0, 5), output
        assert "skipped" in output.lower()
        assert "no verification claim" in output
        assert "FAILED" not in output

        collected = _pytest(directory, ["--collect-only", str(verify_file)], None)
        collect_output = collected.stdout + collected.stderr
        assert collected.returncode in (0, 5), collect_output
        assert "skipped" in collect_output.lower()

"""pytest items for `v.model` goals, run through the real core and TLC.

The plugin has to map driver claims to items by id, not by source function, so
these tests use the native `veryveri-verify` plus the TLC backend instead of a
fake: the point is that `model#invariantN-name` and
`model#temporal-name-kind` line up and that the failure text carries the model
scope and the counterexample.
"""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

import _support as support

REQUEST = "examples/properties/models/request.verify.py"
REQUEST_MISSING = "tests/python/fixtures/models/request_missing.verify.py"
LEDGER = "tests/python/fixtures/models/ledger.verify.py"
UNSUPPORTED = "tests/python/fixtures/models/unsupported.verify.py"


def _verify_command() -> str:
    return f"{support.VERIFY} --temporal-backend {support.TLC}"


def _pytest(paths: list[str], cwd: Path | None = None) -> subprocess.CompletedProcess:
    environment = dict(os.environ)
    environment["PYTHONPATH"] = os.pathsep.join(
        [str(support.FRONTEND), str(support.REPO), environment.get("PYTHONPATH", "")]
    )
    environment["VERYVERI_VERIFY"] = _verify_command()
    return subprocess.run(
        [
            sys.executable,
            "-m",
            "pytest",
            *paths,
            *support.plugin_arguments(),
            "-v",
        ],
        capture_output=True,
        text=True,
        cwd=cwd or support.REPO,
        env=environment,
        timeout=300,
    )


#===-----------------------------------------------------------------------===#
# One item per model goal
#===-----------------------------------------------------------------------===#


def test_request_model_goal_is_one_passing_item():
    support.require_tools(tlc=True)
    completed = _pytest([REQUEST])
    output = completed.stdout + completed.stderr
    assert completed.returncode == 0, output
    assert f"{REQUEST}::request.leads_to PASSED" in output
    assert "1 passed" in output


def test_missing_done_model_goal_fails_with_violated_verdict_and_trace():
    support.require_tools(tlc=True)
    completed = _pytest([REQUEST_MISSING])
    output = completed.stdout + completed.stderr
    assert completed.returncode != 0
    assert f"{REQUEST_MISSING}::request_missing.leads_to FAILED" in output
    # The failure names the goal, the model and its scope, and carries the
    # counterexample trace back to the source declarations.
    assert "model goal 'leads_to'" in output
    assert "model @request_missing" in output
    assert "claim request_missing#temporal-leads_to-leads_to" in output
    assert "verdict: violated" in output
    assert "counterexample:" in output
    assert "accept (declared at" in output
    assert "finish (declared at" in output
    assert "scope: model @request_missing" in output


def test_invariant_only_ledger_model_passes():
    support.require_tools(tlc=True)
    completed = _pytest([LEDGER])
    output = completed.stdout + completed.stderr
    assert completed.returncode == 0, output
    assert f"{LEDGER}::ledger.invariant PASSED" in output


def test_unsupported_operation_model_goal_is_unknown_with_the_gap():
    support.require_tools(tlc=True)
    completed = _pytest([UNSUPPORTED])
    output = completed.stdout + completed.stderr
    assert completed.returncode != 0
    assert f"{UNSUPPORTED}::unsupported.invariant FAILED" in output
    assert "verdict: unknown" in output
    assert "vv.unsupported" in output
    # The source-level reason travels with the item, not just the backend text.
    assert "for statement inside an operation" in output
    assert "counters.py:13" in output


#===-----------------------------------------------------------------------===#
# Properties and models in one file, and ordinary tests alongside
#===-----------------------------------------------------------------------===#

MIXED_VERIFY = '''"""A property and a model in one verification file."""

from veryveri import v

from request import RequestState, accept, finish


@v.property("accepted implies queued or done")
def accept_spec(state: RequestState):
    v.ensure(state.accepted == state.accepted)


with v.model(initial=RequestState(accepted=False, queued=False, done=False)):
    v.operation(accept)
    v.operation(finish, enabled=lambda s: s.queued)
    v.leads_to(lambda s: s.accepted, lambda s: s.done)
'''


def test_one_file_yields_property_and_model_items_and_ordinary_tests_still_run():
    support.require_tools(tlc=True)
    with tempfile.TemporaryDirectory() as raw:
        directory = Path(raw)
        shutil.copy(
            support.FIXTURES / "models" / "request.py", directory / "request.py"
        )
        (directory / "mixed.verify.py").write_text(MIXED_VERIFY, encoding="utf-8")
        (directory / "test_plain.py").write_text(
            "def test_plain():\n    assert 1 + 1 == 2\n", encoding="utf-8"
        )
        completed = _pytest(
            [str(directory / "mixed.verify.py"), str(directory / "test_plain.py")],
            cwd=directory,
        )
        output = completed.stdout + completed.stderr
        assert "mixed.verify.py::accept_spec" in output
        assert "mixed.verify.py::mixed.leads_to PASSED" in output
        assert "test_plain.py::test_plain PASSED" in output
        # The property has no logic backend configured, so it fails as a tool
        # error; what matters here is that both kinds of item exist at once.
        assert "mixed.verify.py::accept_spec FAILED" in output
        assert "2 failed" not in output


#===-----------------------------------------------------------------------===#
# Unit details of the mapping
#===-----------------------------------------------------------------------===#


def test_claim_map_keeps_claim_ids():
    from veryveri_frontend import protocol

    payload = {"claims": [
        {
            "claim_id": "request#temporal-leads_to-leads_to",
            "policy_result": "satisfied",
            "file": "request.verify.py",
            "line": 8,
            "column": 5,
            "scope": "model @request",
        },
        {
            "claim_id": "request#invariant1-invariant",
            "policy_result": "violated",
            "file": "request.verify.py",
            "line": 7,
            "column": 5,
            "scope": "model @request",
        },
    ]}
    claims: dict[str, protocol.Verdict] = {}
    properties = protocol.parse_report(payload, ["request"], claim_map=claims)
    assert set(claims) == {
        "request#temporal-leads_to-leads_to",
        "request#invariant1-invariant",
    }
    # The aggregate follows the property-name prefix rule; model items do not
    # use it.
    assert properties["request"].result == "violated"


def test_goal_item_names_stay_unique():
    from veryveri_frontend import pytest_plugin
    from veryveri_frontend.models import ModelGoal

    used = {"request.leads_to"}
    goal = ModelGoal(
        kind="invariant",
        name="leads_to",
        claim_id="request#invariant1-leads_to",
        loc=pytest_plugin.Loc("request.verify.py", 7, 5),
    )
    name = pytest_plugin._goal_item_name("request", goal, used)
    assert name == "request.leads_to.invariant"
    used.add(name)
    goal.name = "leads_to"
    second = ModelGoal(
        kind="temporal",
        name="leads_to",
        claim_id="request#temporal-leads_to-leads_to",
        loc=pytest_plugin.Loc("request.verify.py", 8, 5),
        temporal_kind="leads_to",
    )
    name = pytest_plugin._goal_item_name("request", second, used)
    assert name == "request.leads_to.leads_to"

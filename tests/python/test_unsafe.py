"""`unsafe` declarations: trust scopes, risk paths and the trust policy.

An unsafe declaration is a premise, not a proof.  The frontend wraps the
promised clauses in `vv.trust_scope`; the driver records the boundary with its
audit state and the policy decides whether a consumer may rely on it.  The
acceptance here is the report itself: no strength levels, a risk path naming
the boundary, and refusal under `--trust deny` / `--trust strict`.
"""

from __future__ import annotations

import _support as support

UNSAFE = "tests/python/fixtures/unsafe/unsafe.verify.py"


def _extract():
    extraction = support.extract(UNSAFE)
    support.assert_driver_accepts(extraction.module_text)
    return extraction


def _claims(module_text: str, *arguments: str):
    completed, report = support.run_verification(module_text, list(arguments))
    assert report is not None, completed.stderr
    return completed, {claim["claim_id"]: claim for claim in report["claims"]}


def _function_body(module_text: str, name: str) -> str:
    return module_text.split(f"func.func @{name}(", 1)[1].split("\n  func.func ", 1)[0]


#===-----------------------------------------------------------------------===#
# Emission
#===-----------------------------------------------------------------------===#


def test_unsafe_property_wraps_its_ensures_in_a_trust_scope():
    text = _extract().module_text
    body = _function_body(text, "unsafe_spec")
    assert 'attributes {vv.property = "normalize keeps the sign of the input", vv.target = "unsafe_proved"}' in text
    assert (
        'vv.trust_scope attributes {contract = "ensure result >= value; '
        'ensure result >= 0", reason = "declared unsafe property", '
        'audit_status = "pending"} {'
    ) in body
    # The clauses are inside the boundary, the function terminator is not.
    assert "vv.ensure" in body.split("vv.trust_scope", 1)[1]
    assert body.count("vv.ensure") == 2
    assert 'audit_digest' not in body
    # A developer-stated reason is carried verbatim.
    reason = _function_body(text, "unsafe_with_gap")
    assert 'reason = "legacy code reviewed"' in reason


def test_unsafe_contract_function_is_a_trusted_boundary():
    text = _extract().module_text
    body = _function_body(text, "audited")
    assert 'attributes {vv.target = "unsafe_proved"}' in text
    assert 'contract = "require value >= 0; ensure result >= 0"' in body
    assert 'reason = "reviewed with the platform team"' in body
    assert 'audit_status = "pending"' in body
    # The trusted region closes before the function returns.
    closing = body.split("vv.trust_scope", 1)[1].split("vv.yield", 1)[1].strip()
    assert closing.startswith("} loc(")
    assert closing.splitlines()[1].strip().startswith("return")


def test_gaps_are_still_emitted_inside_an_unsafe_scope():
    """The declaration covers the contract, not the analysis."""
    text = _extract().module_text
    body = _function_body(text, "unsafe_with_gap")
    scoped = body.split("vv.trust_scope", 1)[1]
    assert 'vv.unsupported {what = "tuple literal"}' in scoped
    assert "vv.ensure" in scoped


def test_unsafe_bounded_proved_is_an_explicit_level():
    """Trust is not smuggled into a strength word: the level says it."""
    text = _extract().module_text
    body = _function_body(text, "bounded_helper")
    assert 'attributes {vv.target = "unsafe_bounded_proved"}' in text
    assert "vv.trust_scope" in body
    assert 'reason = "only checked on the documented small domain"' in body
    claim = _claims(text)[1]["bounded_helper#ensure1"]
    assert claim["policy_result"] == "unsafe"
    assert claim["own_level"] is None and claim["effective_level"] is None


#===-----------------------------------------------------------------------===#
# Report: unsafe with no strength levels, and one risk path per boundary
#===-----------------------------------------------------------------------===#


def test_unsafe_claim_has_no_levels_and_names_the_risk_path():
    claims = _claims(_extract().module_text)[1]
    claim = claims["unsafe_spec#ensure1"]
    assert claim["policy_result"] == "unsafe"
    assert claim["own_level"] is None
    assert claim["effective_level"] is None
    assert claim["checker"] == "developer-declaration 1"
    assert len(claim["risk_paths"]) == 1
    path = claim["risk_paths"][0]
    assert "tests/python/fixtures/unsafe/unsafe.verify.py:6:1" in path
    assert "ensure result >= value" in path
    assert "(audit: pending)" in path
    assert claim["trusted_scopes"][0]["audit_status"] == "pending"
    assert claim["trusted_scopes"][0]["reason"] == "declared unsafe property"


def test_unsafe_contract_claim_is_unsafe_too():
    claims = _claims(_extract().module_text)[1]
    claim = claims["audited#ensure1"]
    assert claim["policy_result"] == "unsafe"
    assert claim["own_level"] is None and claim["effective_level"] is None
    assert "normalize.py:16:1" in claim["risk_paths"][0]
    assert "(audit: pending)" in claim["risk_paths"][0]


def test_trust_deny_refuses_the_declaration():
    completed, claims = _claims(_extract().module_text, "--trust", "deny")
    claim = claims["unsafe_spec#ensure1"]
    assert claim["policy_result"] == "violated"
    assert any("trusted declarations" in item and "denies" in item for item in claim["assumptions"])
    assert completed.returncode != 0


def test_trust_strict_requires_an_approved_audit():
    completed, claims = _claims(_extract().module_text, "--trust", "strict")
    claim = claims["unsafe_spec#ensure1"]
    assert claim["policy_result"] == "violated"
    assert any("no approved audit" in item for item in claim["assumptions"])
    assert completed.returncode != 0


def test_ordinary_property_is_unaffected_by_the_trust_policy():
    """A non-unsafe clause is not covered by a neighbouring declaration."""
    for arguments in ((), ("--trust", "deny"), ("--trust", "strict")):
        claims = _claims(_extract().module_text, *arguments)[1]
        claim = claims["ordinary_spec#ensure1"]
        # No backend is configured for a logic claim here, so the source
        # guards are the only evidence there is and they confirm nothing: the
        # claim stays inconclusive.  The point of the test is that it never
        # becomes `unsafe` and never inherits the neighbour's trust boundary.
        assert claim["policy_result"] in {"unknown", "tool_error"}
        assert claim["trusted_scopes"] == []
        assert claim["risk_paths"] == []


#===-----------------------------------------------------------------------===#
# Golden output
#===-----------------------------------------------------------------------===#


def test_unsafe_module_matches_golden():
    assert _extract().module_text == support.golden("unsafe.mlir")


#===-----------------------------------------------------------------------===#
# pytest item mapping follows the same verdict table
#===-----------------------------------------------------------------------===#


def test_pytest_item_passes_under_allow_and_fails_under_deny():
    import os
    import subprocess
    import sys

    from pathlib import Path

    def run(trust: str | None) -> subprocess.CompletedProcess:
        environment = dict(os.environ)
        environment["PYTHONPATH"] = str(support.FRONTEND)
        command = str(support.VERIFY)
        if trust is not None:
            command += f" --trust {trust}"
        environment["VERYVERI_VERIFY"] = command
        return subprocess.run(
            [
                sys.executable,
                "-m",
                "pytest",
                UNSAFE,
                *support.plugin_arguments(),
                "-v",
            ],
            capture_output=True,
            text=True,
            cwd=Path(support.REPO),
            env=environment,
            timeout=180,
        )

    allowed = run(None)
    assert f"{UNSAFE}::unsafe_spec PASSED" in (allowed.stdout + allowed.stderr)
    denied = run("deny")
    assert denied.returncode != 0
    assert f"{UNSAFE}::unsafe_spec FAILED" in (denied.stdout + denied.stderr)

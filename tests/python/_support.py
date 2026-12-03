"""Shared helpers for the Python frontend tests.

The tests are plain ``assert`` functions so the suite runs under pytest *and*
with ``python3 tests/python/run_all.py`` (no third-party dependency).  Importing
this module puts ``frontends/python`` on ``sys.path`` and moves to the
repository root, because the frontend records source locations relative to the
working directory and the golden files depend on that being stable.
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
FRONTEND = REPO / "frontends" / "python"
GOLDEN = Path(__file__).resolve().parent / "golden"
FIXTURES = Path(__file__).resolve().parent / "fixtures"
EXAMPLES = REPO / "examples" / "properties" / "python"
DRIVER = REPO / "build" / "tools" / "veryveri-opt" / "veryveri-opt"
VERIFY = REPO / "build" / "tools" / "veryveri-verify" / "veryveri-verify"
TLC = REPO / "build" / "backends" / "tlc" / "veryveri-tlc"

if str(FRONTEND) not in sys.path:
    sys.path.insert(0, str(FRONTEND))
# The runtime declaration package (`veryveri`) lives at the repository root.
if str(REPO) not in sys.path:
    sys.path.insert(1, str(REPO))
os.chdir(REPO)


def extract(relative_path: str | Path, optimize: bool | None = None):
    """Extract a verification file, as the CLI would."""
    from veryveri_frontend import extract as extract_module

    path = Path(relative_path)
    if not path.is_absolute():
        path = REPO / path
    return extract_module(path, optimize=optimize)


def run_driver(module_text: str) -> subprocess.CompletedProcess:
    """Run veryveri-opt on a module; the result must parse and verify."""
    with tempfile.NamedTemporaryFile("w", suffix=".mlir", delete=False, encoding="utf-8") as handle:
        handle.write(module_text)
        path = Path(handle.name)
    try:
        return subprocess.run(
            [str(DRIVER), str(path), "-o", os.devnull], capture_output=True, text=True
        )
    finally:
        path.unlink(missing_ok=True)


def assert_driver_accepts(module_text: str) -> None:
    completed = run_driver(module_text)
    assert completed.returncode == 0, (
        f"veryveri-opt rejected the module (exit {completed.returncode}):\n"
        f"{completed.stderr}"
    )


def golden(name: str) -> str:
    return (GOLDEN / name).read_text(encoding="utf-8")


def op_lines(module_text: str) -> list[str]:
    """Operation lines (the ones carrying a location), in emission order."""
    return [line.strip() for line in module_text.splitlines() if " loc(" in line]


def op_mnemonics(module_text: str) -> set[str]:
    return set(re.findall(r"\b(?:vv|arith|scf)\.\w+(?:\.\w+)*", module_text))


def ensure_locations(module_text: str) -> list[str]:
    pattern = re.compile(r"vv\.ensure .*?(loc\([^)]*\))")
    return [match.group(1) for match in pattern.finditer(module_text)]


def gaps_json(extraction) -> list[dict]:
    return [gap.as_json() for gap in extraction.gaps]


def run_verification(module_text: str, extra_arguments: list[str] | None = None):
    """Run veryveri-verify on a module and return (completed, report JSON)."""
    directory = tempfile.mkdtemp(prefix="veryveri-verify-test-")
    try:
        module = Path(directory) / "module.mlir"
        module.write_text(module_text, encoding="utf-8")
        report_dir = Path(directory) / "report"
        completed = subprocess.run(
            [str(VERIFY), str(module), "--out", str(report_dir), *(extra_arguments or [])],
            capture_output=True,
            text=True,
            timeout=300,
        )
        report_file = report_dir / "report.json"
        report = json.loads(report_file.read_text(encoding="utf-8")) if report_file.is_file() else None
        return completed, report
    finally:
        import shutil

        shutil.rmtree(directory, ignore_errors=True)


def temporal_arguments() -> list[str]:
    return ["--temporal-backend", str(TLC)]


def claims_by_id(report: dict | None) -> dict[str, dict]:
    if not report:
        return {}
    return {claim["claim_id"]: claim for claim in report.get("claims", [])}


def plugin_arguments() -> list[str]:
    """How to load the pytest plugin in this environment.

    Installed distributions expose it through the ``pytest11`` entry point, and
    passing ``-p`` as well makes pytest refuse the duplicate registration; a
    source checkout needs the explicit ``-p``.
    """
    import importlib.metadata as metadata

    try:
        entry_points = metadata.entry_points(group="pytest11")
    except TypeError:  # pragma: no cover - Python < 3.10 metadata API
        entry_points = metadata.entry_points().get("pytest11", [])
    for entry_point in entry_points:
        if "veryveri_frontend.pytest_plugin" in getattr(entry_point, "value", ""):
            return []
    return ["-p", "veryveri_frontend.pytest_plugin"]


def require_tools(tlc: bool = False) -> None:
    """Skip (not fail) when the external checker this test needs is absent."""
    import shutil
    import unittest

    missing: list[str] = []
    if not VERIFY.is_file():
        missing.append(str(VERIFY))
    if tlc:
        if not TLC.is_file():
            missing.append(str(TLC))
        if shutil.which("java") is None:
            missing.append("java")
        if not (REPO / ".tools" / "tla2tools.jar").is_file():
            missing.append(str(REPO / ".tools" / "tla2tools.jar"))
    if missing:
        raise unittest.SkipTest("missing checker/toolchain: " + ", ".join(missing))

"""Shared helpers for the Python frontend tests.

The tests are plain ``assert`` functions so the suite runs under pytest *and*
with ``python3 tests/python/run_all.py`` (no third-party dependency).  Importing
this module puts ``frontends/python`` on ``sys.path`` and moves to the
repository root, because the frontend records source locations relative to the
working directory and the golden files depend on that being stable.
"""

from __future__ import annotations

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

if str(FRONTEND) not in sys.path:
    sys.path.insert(0, str(FRONTEND))
os.chdir(REPO)


def extract(relative_path: str | Path):
    """Extract a verification file, as the CLI would."""
    from veryveri_frontend import extract as extract_module

    path = Path(relative_path)
    if not path.is_absolute():
        path = REPO / path
    return extract_module(path)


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

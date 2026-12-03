"""Run the frontend test suite without pytest.

The design of the suite is "plain asserts first": every test is a function
that raises on failure, so a checkout with only CPython can verify a build.
Tests that need a live pytest session (the plugin end-to-end ones) are marked
``requires_pytest`` and are skipped when pytest is not importable.
"""

from __future__ import annotations

import importlib
import importlib.util
import sys
import traceback
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

import _support  # noqa: E402  (sets sys.path and cwd)

assert _support.REPO.is_dir(), "test support must resolve the repository root"


def main() -> int:
    have_pytest = importlib.util.find_spec("pytest") is not None
    passed = 0
    failures: list[tuple[str, str]] = []
    skipped: list[str] = []
    for path in sorted(HERE.glob("test_*.py")):
        module = importlib.import_module(path.stem)
        for name in sorted(vars(module)):
            if not name.startswith("test_"):
                continue
            function = getattr(module, name)
            if not callable(function):
                continue
            if getattr(function, "requires_pytest", False) and not have_pytest:
                skipped.append(f"{path.name}::{name} (needs pytest)")
                continue
            try:
                function()
            except unittest.SkipTest as reason:
                skipped.append(f"{path.name}::{name} ({reason})")
            except Exception:
                failures.append((f"{path.name}::{name}", traceback.format_exc()))
            else:
                passed += 1

    for title, trace in failures:
        print(f"FAIL {title}\n{trace}")
    for title in skipped:
        print(f"SKIP {title}")
    print(f"{passed} passed, {len(failures)} failed, {len(skipped)} skipped")
    return 1 if failures else 0


if __name__ == "__main__":
    raise SystemExit(main())

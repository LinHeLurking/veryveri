"""pytest plugin: statically collect ``@v.property`` and report core verdicts.

Why a plugin instead of ordinary imports: the design requires that property
files and their callbacks are never executed during collection (DESIGN §7.4,
mlir-migration §"Python 前端交付同一份 IR").  ``pytest_collect_file`` therefore
matches ``*.verify.py`` and reads the decorators from the ``ast``; nothing is
imported.  Files that are not ``*.verify.py`` are untouched, so a project's
normal pytest suite keeps running unchanged.

Each property becomes one item.  Running one item means:

1. extract the file to shared MLIR (cached per file, keyed by mtime and size,
   so a file with many properties is lowered once);
2. run the configured core driver **once per file** and cache its verdicts;
3. map the verdict to pass/fail using the design's table: ``satisfied`` and
   ``accepted_with_downgrade`` pass; ``unknown``, ``violated``, incomplete and
   tool errors fail with the failing condition, source location and reason.

The driver command is configurable because the native ``veryveri-verify`` is
not installed everywhere yet: ``VERYVERI_VERIFY`` (or the ``veryveri_verify``
ini option) selects it, and the wire format is documented in
:mod:`veryveri_frontend.protocol`.  While it is absent, items fail with an
explicit "driver not found" message — never a silent pass and never a crash.

Loading: install the package and pytest auto-loads this module through the
``pytest11`` entry point; without an install, load it explicitly with
``-p veryveri_frontend.pytest_plugin``.  Do not do both in one invocation —
pytest refuses to register the same module under two names.
"""

from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path

import pytest

from . import protocol
from .extract import Extraction, extract
from .ir import Gap, Loc
from .symbols import ExtractionError

_VERIFY_SUFFIX = ".verify.py"


#===-----------------------------------------------------------------------===#
# Caches
#===-----------------------------------------------------------------------===#


@dataclass(frozen=True)
class _FileKey:
    path: str
    mtime_ns: int
    size: int


_extraction_cache: dict[_FileKey, Extraction] = {}
_report_cache: dict[tuple[_FileKey, tuple[str, ...], tuple[str, ...]], protocol.FileReport] = {}


def _file_key(path: Path) -> _FileKey:
    stat = path.stat()
    return _FileKey(str(path.resolve()), stat.st_mtime_ns, stat.st_size)


def load_extraction(path: Path) -> Extraction:
    """Extract once per file; the AST is re-read only when the file changes."""
    key = _file_key(path)
    cached = _extraction_cache.get(key)
    if cached is None:
        cached = extract(path)
        _extraction_cache[key] = cached
    return cached


def _verify_report(
    path: Path, extraction: Extraction, command: list[str], timeout: float
) -> protocol.FileReport:
    names = tuple(property_.name for property_ in extraction.properties)
    key = (_file_key(path), names, tuple(command))
    cached = _report_cache.get(key)
    if cached is None:
        cached = protocol.run_verify(extraction.module_text, list(names), command, timeout)
        _report_cache[key] = cached
    return cached


#===-----------------------------------------------------------------------===#
# Collection
#===-----------------------------------------------------------------------===#


def pytest_addoption(parser: pytest.Parser) -> None:
    parser.addini(
        "veryveri_verify",
        "command that verifies a shared-MLIR module (default: $VERYVERI_VERIFY or "
        "build/tools/veryveri-verify/veryveri-verify)",
        default="",
    )
    parser.addini(
        "veryveri_verify_timeout",
        "seconds to wait for the verification command",
        default="300",
    )


def pytest_configure(config: pytest.Config) -> None:
    config.addinivalue_line(
        "markers", "veryveri: property collected from a *.verify.py verification file"
    )


def pytest_collect_file(file_path: Path, parent: pytest.Collector):
    path = Path(str(file_path))
    if not path.name.endswith(_VERIFY_SUFFIX) or not path.is_file():
        return None
    # Files passed on the command line are "initial paths": pytest's builtin
    # python collector ignores its own pattern filter for them and would
    # import the verification file.  `pytest_pycollect_makemodule` below wins
    # that case; an initial path is skipped here so the file is not collected
    # twice.
    if _is_initial_path(parent, path):
        return None
    return PropertyFile.from_parent(parent, path=path)


@pytest.hookimpl(tryfirst=True)
def pytest_pycollect_makemodule(module_path: Path, parent: pytest.Collector):
    """Collect an explicitly named ``*.verify.py`` without importing it."""
    path = Path(str(module_path))
    if path.name.endswith(_VERIFY_SUFFIX) and path.is_file():
        return PropertyFile.from_parent(parent, path=path)
    return None


def _is_initial_path(parent: pytest.Collector, path: Path) -> bool:
    session = getattr(parent, "session", None)
    if session is None:
        return False
    try:
        return bool(session.isinitpath(path))
    except Exception:  # pragma: no cover - defensive for older/newer pytest
        return False


class PropertyFile(pytest.File):
    """A verification file; its items are the statically declared properties."""

    def collect(self):
        try:
            extraction = load_extraction(Path(str(self.path)))
        except ExtractionError as error:
            # A file that cannot be lowered is still a test result: silently
            # collecting nothing would hide a broken verification file.
            yield ExtractionFailure.from_parent(
                self, name=f"{Path(str(self.path)).name}::extraction", reason=str(error)
            )
            return
        for property_ in extraction.properties:
            yield PropertyItem.from_parent(
                self,
                name=property_.name,
                label=property_.label,
                source_loc=property_.loc,
                gaps=tuple(extraction.gaps_for(property_.name)),
            )


class ExtractionFailure(pytest.Item):
    """One failing item standing in for a file that could not be extracted."""

    def __init__(self, *, reason: str, **kwargs) -> None:
        super().__init__(**kwargs)
        self.reason = reason

    def runtest(self) -> None:
        pytest.fail(f"VeryVeri could not extract this verification file:\n{self.reason}", pytrace=False)

    def reportinfo(self):
        return self.path, 0, "verification file extraction"


class PropertyItem(pytest.Item):
    """One ``@v.property`` function."""

    def __init__(
        self,
        *,
        label: str,
        source_loc: Loc,
        gaps: tuple[Gap, ...],
        **kwargs,
    ) -> None:
        super().__init__(**kwargs)
        self.label = label
        self.source_loc = source_loc
        self.gaps = gaps

    # -- execution ------------------------------------------------------- #

    def runtest(self) -> None:
        config = self.config
        command = protocol.resolve_command(config.getini("veryveri_verify"))
        timeout = _timeout(config)

        extraction = load_extraction(Path(str(self.path)))
        report = _verify_report(Path(str(self.path)), extraction, command, timeout)

        if report.tool_error:
            pytest.fail(
                f"VeryVeri checker did not produce a result for "
                f"{self.source_loc.file}:{self.source_loc.line} "
                f"({self.label or self.name}):\n{report.tool_error}",
                pytrace=False,
            )

        verdict = report.for_property(self.name)
        if verdict is None:
            pytest.fail(
                f"VeryVeri checker returned no verdict for {self.name!r}"
                f" ({self.label or 'unlabelled property'}) at "
                f"{self.source_loc.file}:{self.source_loc.line}; "
                f"got: {', '.join(sorted(report.properties)) or 'nothing'}",
                pytrace=False,
            )

        if verdict.passed:
            # Gaps still matter for a passing verdict: the report must not read
            # as "everything was checked" when part of the prefix was not.
            if self.gaps:
                self.warn(
                    UserWarning(
                        f"{self.name}: passed but has {len(self.gaps)} coverage gap(s): "
                        + "; ".join(f"{gap.loc.file}:{gap.loc.line} {gap.what}" for gap in self.gaps)
                    )
                )
            return

        pytest.fail(self._failure_message(verdict, report), pytrace=False)

    def _failure_message(self, verdict: protocol.Verdict, report: protocol.FileReport) -> str:
        lines = [
            f"VeryVeri property {self.name!r} ({self.label or 'unlabelled'}) "
            f"at {self.source_loc.file}:{self.source_loc.line}:{self.source_loc.column}",
            f"verdict: {verdict.result}",
        ]
        detail = verdict.describe()
        if detail:
            lines.append(detail)
        if verdict.gaps:
            lines.append("core-reported coverage gaps: " + "; ".join(verdict.gaps))
        if self.gaps:
            lines.append(
                "coverage gaps in this property's execution prefix: "
                + "; ".join(f"{gap.loc.file}:{gap.loc.line} {gap.what}" for gap in self.gaps)
            )
        if verdict.is_tool_error:
            lines.append(f"checker command: {' '.join(report.command)}")
            stderr = report.stderr.strip()
            if stderr:
                lines.append(f"stderr:\n{stderr}")
        return "\n".join(lines)

    def reportinfo(self):
        return self.path, max(self.source_loc.line - 1, 0), f"property {self.name}"


def _timeout(config: pytest.Config) -> float:
    raw = os.environ.get("VERYVERI_VERIFY_TIMEOUT") or config.getini("veryveri_verify_timeout")
    try:
        return float(raw)
    except (TypeError, ValueError):
        return 300.0

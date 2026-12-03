"""pytest plugin: statically collect properties and model goals as test items.

Why a plugin instead of ordinary imports: the design requires that property
files and their callbacks are never executed during collection (DESIGN §7.4,
mlir-migration §"Python 前端交付同一份 IR").  ``pytest_collect_file`` therefore
matches ``*.verify.py`` and reads the decorators from the ``ast``; nothing is
imported.  Files that are not ``*.verify.py`` are untouched, so a project's
normal pytest suite keeps running unchanged.

Each ``@v.property`` and each ``v.model`` goal becomes one item: a property
aggregates its ``vv.ensure`` claims, a model goal is exactly one claim
(``model#invariantN-name`` or ``model#temporal-name-kind``).  Running an item
means:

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
``pytest11`` entry point; in a source checkout without an install, load it with
``-p veryveri_frontend.pytest_plugin``.  Use one or the other: pytest refuses
to register the same module under two names, so passing ``-p`` while the entry
point is installed is an error.  ``-p`` is only for running from a source tree.
"""

from __future__ import annotations

import os
import warnings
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
    properties = tuple(property_.name for property_ in extraction.properties)
    goals = tuple(
        goal.claim_id for model in extraction.models for goal in model.goals
    )
    contracts = tuple(
        function.claim_id(index)
        for function in extraction.functions
        for index in range(1, len(function.ensures) + 1)
    )
    key = (_file_key(path), properties + goals + contracts, tuple(command))
    cached = _report_cache.get(key)
    if cached is None:
        cached = protocol.run_verify(
            extraction.module_text, list(properties), command, timeout
        )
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
    if not _claim_path(parent, path):
        return None
    return PropertyFile.from_parent(parent, path=path)


@pytest.hookimpl(tryfirst=True)
def pytest_pycollect_makemodule(module_path: Path, parent: pytest.Collector):
    """Collect an explicitly named ``*.verify.py`` without importing it."""
    path = Path(str(module_path))
    if path.name.endswith(_VERIFY_SUFFIX) and path.is_file():
        if not _claim_path(parent, path):
            return None
        return PropertyFile.from_parent(parent, path=path)
    return None


def _claim_path(parent: pytest.Collector, path: Path) -> bool:
    """Collect a verification file once per session.

    Defensive against the plugin being registered twice (for example an
    installed entry point plus an explicit ``-p``): pytest usually refuses that,
    but a duplicate registration that slips through must not produce duplicate
    items or duplicate driver runs.
    """
    session = getattr(parent, "session", None)
    if session is None:  # pragma: no cover - collectors always have a session
        return True
    claimed = getattr(session, "_veryveri_collected_paths", None)
    if claimed is None:
        claimed = set()
        setattr(session, "_veryveri_collected_paths", claimed)
    resolved = str(path.resolve())
    if resolved in claimed:
        return False
    claimed.add(resolved)
    return True


def _is_initial_path(parent: pytest.Collector, path: Path) -> bool:
    session = getattr(parent, "session", None)
    if session is None:
        return False
    try:
        return bool(session.isinitpath(path))
    except Exception:  # pragma: no cover - defensive for older/newer pytest
        return False


class PropertyFile(pytest.File):
    """A verification file; its items are the statically declared claims."""

    def collect(self):
        try:
            extraction = load_extraction(Path(str(self.path)))
        except ExtractionError as error:
            # A file that cannot be lowered is still a test result: silently
            # collecting nothing would hide a broken verification file.
            return [
                ExtractionFailure.from_parent(
                    self,
                    name=f"{Path(str(self.path)).name}::extraction",
                    reason=str(error),
                )
            ]
        used: set[str] = set()
        items: list[pytest.Item] = []
        claimless: list[str] = []
        for property_ in extraction.properties:
            if not property_.has_claims:
                # A property with no `v.ensure` has nothing to check.  That is
                # a mistake in the file, but not a failing test: report it and
                # collect no item for it.
                claimless.append(property_.name)
                continue
            used.add(property_.name)
            items.append(
                PropertyItem.from_parent(
                    self,
                    name=property_.name,
                    label=property_.label,
                    source_loc=property_.loc,
                    gaps=tuple(extraction.gaps_for(property_.name)),
                )
            )
        for model in extraction.models:
            model_gaps = tuple(
                gap
                for gap in extraction.gaps
                if gap.owner == model.symbol or gap.owner in model.operations
            )
            for goal in model.goals:
                name = _goal_item_name(model.symbol, goal, used)
                used.add(name)
                items.append(
                    ModelItem.from_parent(
                        self,
                        name=name,
                        model_symbol=model.symbol,
                        goal=goal,
                        source_loc=goal.loc,
                        gaps=model_gaps,
                    )
                )
        # Clauses of analysed production functions (source contracts) are
        # claims of their own: one item per `vv.ensure`, named after the
        # function and the clause position the core uses in the claim id.
        for function in extraction.functions:
            function_gaps = tuple(extraction.gaps_for(function.symbol))
            for index, site in enumerate(function.ensures, start=1):
                name = f"{function.symbol}.ensure{index}"
                while name in used:
                    name += "_"
                used.add(name)
                items.append(
                    ContractItem.from_parent(
                        self,
                        name=name,
                        function_symbol=function.symbol,
                        claim_id=function.claim_id(index),
                        source_loc=site,
                        gaps=function_gaps,
                    )
                )
        note = ""
        if claimless:
            note = (
                f"{Path(str(self.path)).name}: "
                + ", ".join(repr(name) for name in claimless)
                + " declares no v.ensure, so there is no verification claim"
            )
        if not items:
            # Nothing to run: skip the file with the reason visible, instead of
            # failing a property that has no claim.  The warning is what shows
            # the note in a default run summary.
            message = note or f"{Path(str(self.path)).name}: no verification claim"
            warnings.warn(UserWarning("VeryVeri: " + message))
            pytest.skip(message)
        if note:
            warnings.warn(UserWarning("VeryVeri: " + note))
        return items


class ExtractionFailure(pytest.Item):
    """One failing item standing in for a file that could not be extracted."""

    def __init__(self, *, reason: str, **kwargs) -> None:
        super().__init__(**kwargs)
        self.reason = reason

    def runtest(self) -> None:
        pytest.fail(f"VeryVeri could not extract this verification file:\n{self.reason}", pytrace=False)

    def reportinfo(self):
        return self.path, 0, "verification file extraction"


def _goal_item_name(model: str, goal, used: set[str]) -> str:
    """Item name: the model and the goal, e.g. ``request.leads_to``."""
    base = f"{model}.{goal.name}"
    if base not in used:
        return base
    # Two goals may share a source name (an invariant and a temporal goal
    # called the same); the kind keeps the node id unique.
    suffix = goal.temporal_kind or goal.kind
    candidate = f"{base}.{suffix}"
    index = 2
    while candidate in used:
        candidate = f"{base}.{suffix}_{index}"
        index += 1
    return candidate


def _run_report(item: pytest.Item) -> protocol.FileReport:
    command = protocol.resolve_command(item.config.getini("veryveri_verify"))
    timeout = _timeout(item.config)
    extraction = load_extraction(Path(str(item.path)))
    return _verify_report(Path(str(item.path)), extraction, command, timeout)


def _check_verdict(
    item: pytest.Item,
    verdict: protocol.Verdict,
    report: protocol.FileReport,
    subject: str,
    gaps,
) -> None:
    """Apply the design's verdict table to one item.

    Passing verdicts still surface extraction gaps as a warning: a green item
    must not imply that everything was checked when part of it was not.
    """
    if verdict.passed:
        if gaps:
            item.warn(
                UserWarning(
                    f"{subject}: passed but has {len(gaps)} coverage gap(s): "
                    + "; ".join(f"{gap.loc.file}:{gap.loc.line} {gap.what}" for gap in gaps)
                )
            )
        return
    pytest.fail(_failure_message(subject, verdict, report, gaps), pytrace=False)


def _failure_message(
    subject: str, verdict: protocol.Verdict, report: protocol.FileReport, gaps
) -> str:
    lines = [subject, f"verdict: {verdict.result}"]
    detail = verdict.describe()
    if detail:
        lines.append(detail)
    if verdict.gaps:
        lines.append("core-reported coverage gaps: " + "; ".join(verdict.gaps))
    if gaps:
        lines.append(
            "coverage gaps in this item's execution prefix: "
            + "; ".join(f"{gap.loc.file}:{gap.loc.line} {gap.what}" for gap in gaps)
        )
    if verdict.is_tool_error:
        lines.append(f"checker command: {' '.join(report.command)}")
        stderr = report.stderr.strip()
        if stderr:
            lines.append(f"stderr:\n{stderr}")
    return "\n".join(lines)


class ModelItem(pytest.Item):
    """One invariant or temporal goal of a `vv.model`."""

    def __init__(
        self,
        *,
        model_symbol: str,
        goal,
        source_loc: Loc,
        gaps: tuple[Gap, ...],
        **kwargs,
    ) -> None:
        super().__init__(**kwargs)
        self.model_symbol = model_symbol
        self.goal = goal
        self.source_loc = source_loc
        self.gaps = gaps

    @property
    def subject(self) -> str:
        kind = f"temporal {self.goal.temporal_kind}" if self.goal.kind == "temporal" else "invariant"
        return (
            f"VeryVeri model goal {self.goal.name!r} ({kind}) of model "
            f"@{self.model_symbol} at {self.source_loc.file}:"
            f"{self.source_loc.line}:{self.source_loc.column}; claim {self.goal.claim_id}"
        )

    def runtest(self) -> None:
        report = _run_report(self)
        if report.tool_error:
            pytest.fail(
                f"VeryVeri checker did not produce a result for {self.subject}:\n"
                f"{report.tool_error}",
                pytrace=False,
            )
        verdict = report.claims.get(self.goal.claim_id)
        if verdict is None:
            known = ", ".join(sorted(report.claims)) or "nothing"
            pytest.fail(
                f"VeryVeri checker returned no claim for {self.subject}; got: {known}",
                pytrace=False,
            )
        _check_verdict(self, verdict, report, self.subject, self.gaps)

    def reportinfo(self):
        return self.path, max(self.source_loc.line - 1, 0), f"model goal {self.goal.name}"


class ContractItem(pytest.Item):
    """One `ensure` clause of an analysed production function."""

    def __init__(
        self,
        *,
        function_symbol: str,
        claim_id: str,
        source_loc: Loc,
        gaps: tuple[Gap, ...],
        **kwargs,
    ) -> None:
        super().__init__(**kwargs)
        self.function_symbol = function_symbol
        self.claim_id = claim_id
        self.source_loc = source_loc
        self.gaps = gaps

    @property
    def subject(self) -> str:
        return (
            f"VeryVeri contract clause of {self.function_symbol!r} at "
            f"{self.source_loc.file}:{self.source_loc.line}:{self.source_loc.column}; "
            f"claim {self.claim_id}"
        )

    def runtest(self) -> None:
        report = _run_report(self)
        if report.tool_error:
            pytest.fail(
                f"VeryVeri checker did not produce a result for {self.subject}:\n"
                f"{report.tool_error}",
                pytrace=False,
            )
        verdict = report.claims.get(self.claim_id)
        if verdict is None:
            known = ", ".join(sorted(report.claims)) or "nothing"
            pytest.fail(
                f"VeryVeri checker returned no claim for {self.subject}; got: {known}",
                pytrace=False,
            )
        _check_verdict(self, verdict, report, self.subject, self.gaps)

    def reportinfo(self):
        return self.path, max(self.source_loc.line - 1, 0), f"contract {self.name}"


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

    @property
    def subject(self) -> str:
        return (
            f"VeryVeri property {self.name!r} ({self.label or 'unlabelled'}) "
            f"at {self.source_loc.file}:{self.source_loc.line}:{self.source_loc.column}"
        )

    def runtest(self) -> None:
        report = _run_report(self)
        if report.tool_error:
            pytest.fail(
                f"VeryVeri checker did not produce a result for {self.subject}:\n"
                f"{report.tool_error}",
                pytrace=False,
            )
        verdict = report.for_property(self.name)
        if verdict is None:
            pytest.fail(
                f"VeryVeri checker returned no verdict for {self.subject}; "
                f"got: {', '.join(sorted(report.properties)) or 'nothing'}",
                pytrace=False,
            )
        _check_verdict(self, verdict, report, self.subject, self.gaps)

    def reportinfo(self):
        return self.path, max(self.source_loc.line - 1, 0), f"property {self.name}"


def _timeout(config: pytest.Config) -> float:
    raw = os.environ.get("VERYVERI_VERIFY_TIMEOUT") or config.getini("veryveri_verify_timeout")
    try:
        return float(raw)
    except (TypeError, ValueError):
        return 300.0

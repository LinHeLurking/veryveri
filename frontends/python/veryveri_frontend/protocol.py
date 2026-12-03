"""The frontend <-> core driver protocol used by the pytest plugin.

The native driver (``build/tools/veryveri-verify/veryveri-verify``) exists but
is not installed everywhere yet, so the plugin talks to a *configurable
command* instead of a hard-coded binary.  Keeping the protocol in its own
module serves three purposes:

* one documented wire format for whoever implements ``veryveri-verify``;
* a seam a test can replace with a fake command (see
  ``tests/python/test_pytest_plugin.py``), so the pass/fail mapping is tested
  without a C++ build;
* a single place that decides the difference between "the checker said
  unknown" and "the checker did not run" — the design insists those must never
  be conflated (DESIGN §6.5, Result.h ``ToolError``).

Wire format
-----------

The primary format is the native driver's::

    <command...> <module.mlir> --out <report-dir>

It writes ``<report-dir>/report.json`` with one claim per observation point
(``vv.ensure``)::

    {"schema": "veryveri.report", "claims": [
        {"claim_id": "withdraw_spec#ensure1",
         "policy_result": "violated",     # satisfied | accepted_with_downgrade
                                          # | unsafe | incomplete | unknown
                                          # | tool_error | violated
         "file": "ledger.py", "line": 12, "column": 5,
         "target_level": "bounded_proved", "effective_level": "proved",
         "scope": "...", "counterexample": "...",
         "obligations": ["..."], "coverage_gaps": ["..."]}
    ]}

A claim is attributed to the property whose name prefixes its ``claim_id``
(the frontend names each property ``func.func`` after the Python function, and
the driver appends ``#ensureN``), so several ``v.ensure`` calls in one property
become one pytest item with the worst verdict.

A test double is invoked exactly like the native driver and may print the
report on stdout instead of writing ``report.json``.  These shapes are
accepted on stdout: a ``{"properties": [...]}`` object (or a mapping keyed by
property name), or a bare array of ``{"name": ..., "result": ...}`` entries.
The information per entry is::

    {"properties": [
        {"name": "withdraw_spec",
         "result": "violated",            # satisfied | accepted_with_downgrade
                                          # | unknown | violated | tool_error
         "reason": "counterexample: ...",
         "condition": "result.balance == account.balance - amount",
         "location": "ledger.py:12:5",
         "scope": "account: active, 0 <= amount <= balance",
         "level": "proved"}
    ]}

A list, a mapping keyed by property name, or a string-only result are accepted
there too, so a fake driver is a few lines of Python.  A non-zero exit status
with a parseable report is honoured (per-property results decide), while a
non-zero exit with no report is reported as a tool error.
"""

from __future__ import annotations

import json
import os
import shlex
import shutil
import subprocess
import tempfile
from dataclasses import dataclass, field, replace
from pathlib import Path

#: Results that make a pytest item pass.  Everything else fails: the design's
#: table maps unknown, violated and tool errors to test failures even when no
#: explicit target level was requested.
PASSING_RESULTS = frozenset({"satisfied", "accepted_with_downgrade", "unsafe"})

#: Results that fail with a program-level message (as opposed to "the checker
#: did not run").
ANALYSIS_RESULTS = frozenset({"unknown", "violated", "incomplete"})

TOOL_ERROR_RESULTS = frozenset({"tool_error", "error", "checker_error", "crashed"})


def repo_root() -> Path:
    return Path(__file__).resolve().parents[3]


def default_command() -> str:
    """Future location of the native verification driver."""
    return str(repo_root() / "build" / "tools" / "veryveri-verify" / "veryveri-verify")


def resolve_command(configured: str | None = None) -> list[str]:
    """Command to run: explicit option, then environment, then the default.

    Returning a list (rather than a shell string) keeps quoting predictable
    and makes a missing driver a clean ``FileNotFoundError`` instead of a
    confusing shell error.
    """
    text = configured or os.environ.get("VERYVERI_VERIFY") or default_command()
    return shlex.split(text)


@dataclass(frozen=True)
class Verdict:
    """What the core said about one property."""

    name: str
    result: str
    reason: str = ""
    condition: str = ""
    location: str = ""
    scope: str = ""
    level: str = ""
    target: str = ""
    counterexample: str = ""
    obligations: tuple[str, ...] = ()
    gaps: tuple[str, ...] = ()

    @property
    def passed(self) -> bool:
        return self.result in PASSING_RESULTS

    @property
    def is_tool_error(self) -> bool:
        return self.result in TOOL_ERROR_RESULTS

    def describe(self) -> str:
        parts: list[str] = []
        if self.reason:
            parts.append(self.reason)
        if self.condition:
            parts.append(f"condition: {self.condition}")
        if self.counterexample:
            parts.append(f"counterexample: {self.counterexample}")
        if self.location:
            parts.append(f"at {self.location}")
        if self.scope:
            parts.append(f"scope: {self.scope}")
        if self.target or self.level:
            parts.append(f"target level: {self.target or 'unknown'}; effective: {self.level or 'none'}")
        if self.obligations:
            parts.append("remaining obligations: " + "; ".join(self.obligations))
        if self.gaps:
            parts.append("coverage gaps: " + "; ".join(self.gaps))
        return "\n".join(parts) if len(parts) > 1 else (parts[0] if parts else "")


@dataclass
class FileReport:
    """All verdicts for one module, or the reason the checker did not answer."""

    properties: dict[str, Verdict] = field(default_factory=dict)
    #: Per-claim verdicts keyed by the core's claim id.  A property aggregates
    #: its ``ensure`` claims; a model goal *is* one claim, so pytest items for
    #: models look themselves up here instead of by function prefix.
    claims: dict[str, Verdict] = field(default_factory=dict)
    tool_error: str | None = None
    command: list[str] = field(default_factory=list)
    stdout: str = ""
    stderr: str = ""

    def for_property(self, name: str) -> Verdict | None:
        return self.properties.get(name)


def module_tempfile(module_text: str, directory: str | None = None) -> Path:
    handle = tempfile.NamedTemporaryFile(
        "w", suffix=".mlir", delete=False, dir=directory, encoding="utf-8"
    )
    handle.write(module_text)
    handle.close()
    return Path(handle.name)


def run_verify(
    module_text: str,
    property_names: list[str],
    command: list[str] | None = None,
    timeout: float = 300.0,
) -> FileReport:
    """Run the configured checker once for one module and parse its verdicts."""
    argv = list(command or resolve_command())
    if not argv:
        return FileReport(tool_error="no verification command configured")
    directory = tempfile.mkdtemp(prefix="veryveri-verify-")
    try:
        return _run_verify_in(argv, directory, module_text, property_names, timeout)
    finally:
        shutil.rmtree(directory, ignore_errors=True)


def _run_verify_in(
    argv: list[str],
    directory: str,
    module_text: str,
    property_names: list[str],
    timeout: float,
) -> FileReport:
    module_path = Path(directory) / "module.mlir"
    module_path.write_text(module_text, encoding="utf-8")
    report_dir = Path(directory) / "report"
    invocation = [*argv, str(module_path), "--out", str(report_dir)]
    try:
        completed = subprocess.run(
            invocation, capture_output=True, text=True, timeout=timeout
        )
    except FileNotFoundError:
        return FileReport(
            tool_error=(
                f"VeryVeri core driver not found: {argv[0]}\n"
                "install/build the native core or point VERYVERI_VERIFY at the "
                "verification driver (usage: `veryveri-verify <module.mlir> "
                "--out <report-dir>`)"
            ),
            command=invocation,
        )
    except subprocess.TimeoutExpired:
        return FileReport(
            tool_error=f"verification command timed out after {timeout:g}s: {' '.join(invocation)}",
            command=invocation,
        )

    report = FileReport(command=invocation, stdout=completed.stdout, stderr=completed.stderr)
    payload = None
    report_file = report_dir / "report.json"
    if report_file.is_file():
        try:
            payload = json.loads(report_file.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as error:
            report.tool_error = f"cannot read the driver report {report_file}: {error}"
            return report
    elif completed.stdout.strip():
        # Test doubles may print the report instead of writing it.
        try:
            payload = json.loads(completed.stdout)
        except json.JSONDecodeError:
            payload = None

    if payload is None:
        detail = (completed.stderr or completed.stdout).strip()
        report.tool_error = (
            f"verification command exited {completed.returncode} without a report"
            + (f":\n{detail}" if detail else "")
        )
        return report
    try:
        if isinstance(payload, dict) and "claims" in payload:
            report.properties = parse_report(
                payload, property_names, claim_map=report.claims
            )
        else:
            report.properties = parse_payload(payload)
            report.claims = dict(report.properties)
    except ValueError as error:
        report.tool_error = f"unreadable verification result: {error}"
        return report

    # A property with no observation point produced no claim.  That is not a
    # pass: say so instead of leaving the item silently unaccounted for.
    for name in property_names:
        if name not in report.properties:
            report.properties[name] = Verdict(
                name=name,
                result="unknown",
                reason="the core derived no verification claim for this property "
                       "(no vv.ensure in its body reached the IR)",
            )
    return report


#: Aggregation order when one property has several observation points: the
#: worst claim decides the item, so a counterexample is never hidden behind a
#: satisfied sibling clause (DESIGN §6.5).
_SEVERITY = {
    "satisfied": 0,
    "accepted_with_downgrade": 1,
    "unsafe": 1,
    "incomplete": 2,
    "unknown": 3,
    "tool_error": 4,
    "violated": 5,
}


def parse_report(
    payload: object,
    property_names: list[str],
    claim_map: dict[str, Verdict] | None = None,
) -> dict[str, Verdict]:
    """Parse the native ``report.json`` into verdicts.

    Returns the per-function aggregate (one verdict per property, worst claim
    wins).  When ``claims`` is given, every claim is also stored there under its
    full id, which is what model-goal items select on.
    """
    if not isinstance(payload, dict) or "claims" not in payload:
        raise ValueError("expected a veryveri.report object with a claims array")
    claim_entries = payload["claims"]
    if not isinstance(claim_entries, list):
        raise ValueError("claims must be an array")

    aggregated: dict[str, Verdict] = {}
    for claim in claim_entries:
        if not isinstance(claim, dict):
            raise ValueError(f"claim is not an object: {claim!r}")
        claim_id = claim.get("claim_id")
        if not isinstance(claim_id, str) or not claim_id:
            raise ValueError(f"claim without an id: {claim!r}")
        # `func.func @property` + `#ensureN` (or `@model#goal`) is the whole
        # attribution rule: the name before `#` is the function or model.
        name = claim_id.split("#", 1)[0]
        result = _normalise_result(str(claim.get("policy_result", "unknown")))
        location = ""
        if claim.get("file"):
            location = f"{claim['file']}:{claim.get('line', 0)}:{claim.get('column', 0)}"
        verdict = Verdict(
            name=name,
            result=result,
            # Prefer the unproved condition as the reason; the counterexample
            # gets its own line so a failure does not repeat one string twice.
            reason=_first(claim.get("obligations")),
            location=location,
            scope=_text(claim.get("scope")),
            level=_text(claim.get("effective_level")),
            target=_text(claim.get("target_level")),
            counterexample=_text(claim.get("counterexample")),
            obligations=tuple(_strings(claim.get("obligations"))),
            gaps=tuple(_strings(claim.get("coverage_gaps"))),
        )
        if claim_map is not None:
            claim_map[claim_id] = verdict
        if property_names and name not in property_names:
            continue
        previous = aggregated.get(name)
        if previous is None:
            aggregated[name] = verdict
            continue
        # Keep the worst result, but never drop a sibling clause's gaps or
        # obligations from the report.
        worst = verdict if _severity(verdict.result) > _severity(previous.result) else previous
        aggregated[name] = replace(
            worst,
            obligations=_merge(previous.obligations, verdict.obligations),
            gaps=_merge(previous.gaps, verdict.gaps),
        )
    return aggregated


def _severity(result: str) -> int:
    return _SEVERITY.get(result, _SEVERITY["unknown"])


def _merge(first: tuple[str, ...], second: tuple[str, ...]) -> tuple[str, ...]:
    return tuple(dict.fromkeys((*first, *second)))


def _first(value: object) -> str:
    items = _strings(value)
    return items[0] if items else ""


def _strings(value: object) -> list[str]:
    if value is None:
        return []
    if isinstance(value, str):
        return [value]
    if isinstance(value, list):
        return [item if isinstance(item, str) else json.dumps(item, ensure_ascii=False) for item in value]
    return [json.dumps(value, ensure_ascii=False)]


def parse_payload(payload: object) -> dict[str, Verdict]:
    """Normalise the accepted JSON shapes into ``name -> Verdict``.

    ``claims`` (the native report) is handled by :func:`parse_report`; the
    remaining shapes exist so an alternative or minimal checker can speak the
    same interface.
    """
    entries: list[object]
    if isinstance(payload, dict):
        if "properties" in payload:
            inner = payload["properties"]
            entries = _entries_from(inner)
        elif "results" in payload:
            entries = _entries_from(payload["results"])
        else:
            entries = [{**value, "name": key} if isinstance(value, dict) else {"name": key, "result": value}
                       for key, value in payload.items()]
    elif isinstance(payload, list):
        entries = payload
    else:
        raise ValueError("expected a JSON object or array")

    verdicts: dict[str, Verdict] = {}
    for entry in entries:
        if isinstance(entry, str):
            raise ValueError(f"result entry without a property name: {entry!r}")
        if not isinstance(entry, dict):
            raise ValueError(f"result entry is not an object: {entry!r}")
        name = entry.get("name") or entry.get("property") or entry.get("claim")
        if not isinstance(name, str) or not name:
            raise ValueError(f"result entry without a name: {entry!r}")
        result = entry.get("result") or entry.get("status") or entry.get("outcome")
        if not isinstance(result, str):
            raise ValueError(f"result entry without a result: {entry!r}")
        verdicts[name] = Verdict(
            name=name,
            result=_normalise_result(result),
            reason=_text(entry.get("reason") or entry.get("message")),
            condition=_text(entry.get("condition") or entry.get("predicate")),
            location=_text(entry.get("location") or entry.get("source")),
            scope=_text(entry.get("scope")),
            level=_text(entry.get("level") or entry.get("effective_level")),
        )
    return verdicts


def _entries_from(inner: object) -> list[object]:
    if isinstance(inner, list):
        return inner
    if isinstance(inner, dict):
        return [{**value, "name": key} if isinstance(value, dict) else {"name": key, "result": value}
                for key, value in inner.items()]
    raise ValueError("expected the properties field to be an object or array")


def _normalise_result(result: str) -> str:
    text = result.strip().lower().replace("-", "_").replace(" ", "_")
    aliases = {
        "pass": "satisfied",
        "passed": "satisfied",
        "ok": "satisfied",
        "accepted": "accepted_with_downgrade",
        "fail": "violated",
        "failed": "violated",
        "counterexample": "violated",
        "timeout": "incomplete",
        "checker_failed": "tool_error",
    }
    return aliases.get(text, text)


def _text(value: object) -> str:
    if value is None:
        return ""
    if isinstance(value, str):
        return value
    return json.dumps(value, ensure_ascii=False)

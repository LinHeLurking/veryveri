"""Parse the source contract of a production function.

The runtime_checked level is evidence about a *function*: its own `require` and
`ensure` clauses, plus the guards its body actually executes (DESIGN §4.3).  A
Python function has nowhere to put types, so the contract is a comment block —
the docstring or the `#` block immediately above the `def`::

    @contract
    verify: runtime_checked

    require cost >= 0
    require rate >= 0
    ensure result >= 0

Nothing here is executed: each clause is parsed as an expression and given the
line number it has in the source file, so the emitted `vv.require`/`vv.ensure`
carries a real location.  Unknown clause forms are ignored here and become
frontend gaps where they would matter, never silently stronger guarantees.
"""

from __future__ import annotations

import ast
import re
from dataclasses import dataclass, field

from . import ir, symbols


@dataclass
class Clause:
    """One `require`/`ensure` expression from the contract."""

    expression: ast.expr
    loc: ir.Loc
    on: str = "return"  # "return", "exit" or "reject" for ensures
    #: `require ... else reject`: normal return is forbidden when it fails.
    on_reject: bool = False


@dataclass
class Contract:
    """The declared target and clauses of one function."""

    target: str | None = None
    #: Developer's stated reason for a trusted declaration.
    reason: str | None = None
    requires: list[Clause] = field(default_factory=list)
    ensures: list[Clause] = field(default_factory=list)
    loc: ir.Loc | None = None

    @property
    def empty(self) -> bool:
        return (
            self.target is None
            and self.reason is None
            and not self.requires
            and not self.ensures
        )


_REQUIRE = re.compile(r"^\s*require\s+(.+?)(?:\s+else\s+(reject))?\s*$")
_ENSURE = re.compile(r"^\s*ensure\s+(.+?)(?:\s+on\s+(reject|exit|return))?\s*$")
_VERIFY = re.compile(r"^\s*verify:\s*(\S+)\s*$")
_REASON = re.compile(r"^\s*reason:\s*(.+?)\s*$")
_MARKER = re.compile(r"^\s*@contract\s*$")


def parse(function: symbols.Function) -> Contract | None:
    """Contract of `function`, from its docstring or the comment above it."""
    raw: list[tuple[int, str]] = []
    node = function.node
    docstring = node.body[0] if node.body and _is_docstring(node.body[0]) else None
    if docstring is not None:
        text = docstring.value.value  # type: ignore[attr-defined]
        base_line = docstring.lineno  # first line of the string token
        for offset, line in enumerate(text.splitlines()):
            raw.append((base_line + offset, line))
    comments = _leading_comments(function)
    if comments:
        raw.extend(comments)
    if not raw or not any(_MARKER.match(_content(line)) for _, line in raw):
        return None
    return _parse_lines(function, raw)


def _is_docstring(statement: ast.stmt) -> bool:
    return (
        isinstance(statement, ast.Expr)
        and isinstance(statement.value, ast.Constant)
        and isinstance(statement.value.value, str)
    )


def _leading_comments(function: symbols.Function) -> list[tuple[int, str]]:
    """The contiguous `#` block immediately above the `def`."""
    source = function.module.source
    if not source:
        return []
    lines = source.splitlines()
    index = function.node.lineno - 2  # 0-based line directly above `def`
    collected: list[tuple[int, str]] = []
    while index >= 0 and lines[index].strip().startswith("#"):
        collected.append((index + 1, lines[index]))
        index -= 1
    collected.reverse()
    return collected


def _parse_lines(
    function: symbols.Function, raw: list[tuple[int, str]]
) -> Contract | None:
    contract = Contract(loc=ir.Loc(function.module.display, raw[0][0], 1))
    for line_number, text in raw:
        stripped = _content(text)
        verify = _VERIFY.match(stripped)
        if verify:
            contract.target = verify.group(1)
            continue
        reason = _REASON.match(stripped)
        if reason:
            contract.reason = reason.group(1)
            continue
        ensure = _ENSURE.match(stripped)
        if ensure:
            expression = _expression(ensure.group(1), line_number, function)
            if expression is not None:
                contract.ensures.append(
                    Clause(expression, ir.Loc(function.module.display, line_number, 1), ensure.group(2) or "return")
                )
            continue
        require = _REQUIRE.match(stripped)
        if require:
            expression = _expression(require.group(1), line_number, function)
            if expression is not None:
                contract.requires.append(
                    Clause(
                        expression,
                        ir.Loc(function.module.display, line_number, 1),
                        on_reject=bool(require.group(2)),
                    )
                )
            continue
    return None if contract.empty else contract


def _content(line: str) -> str:
    """The text of a docstring or comment line, without the comment marker."""
    stripped = line.lstrip()
    if stripped.startswith("#"):
        return stripped[1:].lstrip()
    return stripped


def _expression(text: str, line: int, function: symbols.Function) -> ast.expr | None:
    try:
        expression = ast.parse(text, mode="eval").body
    except SyntaxError:
        return None
    # Clause expressions are parsed standalone, so shift them onto the source
    # line they came from; every emitted op then points at the real file.
    ast.increment_lineno(expression, line - 1)
    return expression


def old_arguments(contract: Contract) -> list[ast.expr]:
    """Distinct `old(<expr>)` arguments a contract clause captures at entry."""
    arguments: list[ast.expr] = []
    seen: set[str] = set()
    for clause in [*contract.requires, *contract.ensures]:
        for node in ast.walk(clause.expression):
            if (
                isinstance(node, ast.Call)
                and isinstance(node.func, ast.Name)
                and node.func.id == "old"
                and len(node.args) == 1
                and not node.keywords
            ):
                key = ast.dump(node.args[0])
                if key not in seen:
                    seen.add(key)
                    arguments.append(node.args[0])
    return arguments

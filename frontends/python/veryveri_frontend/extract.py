"""Extraction entry point: verification file + production modules -> MLIR.

A verification file is read twice, never executed:

1. the ``ast`` gives the property bodies and their decorators, so pytest can
   collect test items without importing user code;
2. the imported production modules are parsed on demand and lowered on demand,
   so a property only pulls in the functions it actually calls and a module
   that cannot be resolved becomes a located gap instead of a crash.

What comes out is (a) one ``func.func`` per property, (b) one ``func.func`` per
analysed production function, (c) a coverage-gap list that names every
construct the slice does not model, and (d) a JSON report a test runner or the
core can inspect without re-parsing anything.
"""

from __future__ import annotations

import ast
import os
import re
import sys
from dataclasses import dataclass, field
from pathlib import Path

from . import contract as contract_module
from . import ir, lower, models, symbols
from .emitter import FunctionEmitter, ModuleEmitter


#===-----------------------------------------------------------------------===#
# Reports
#===-----------------------------------------------------------------------===#


@dataclass
class PropertyInfo:
    """A ``@v.property`` function found in the verification file."""

    name: str
    label: str
    loc: ir.Loc
    #: Whether the body statically contains an `ensure`; a property with none
    #: has no verification claim to run.
    has_claims: bool = True
    gaps: list[ir.Gap] = field(default_factory=list)

    def as_json(self) -> dict[str, object]:
        payload: dict[str, object] = {"name": self.name, "label": self.label}
        payload.update(self.loc.as_json())
        payload["gaps"] = [gap.as_json() for gap in self.gaps]
        return payload


@dataclass
class FunctionInfo:
    """An analysed production function that made it into the module."""

    symbol: str
    display: str
    loc: ir.Loc
    #: One location per `vv.ensure` in emission order.  The core names claim N
    #: of a function `<symbol>#ensureN`, so the list position is the claim index.
    ensures: list[ir.Loc] = field(default_factory=list)

    def claim_id(self, index: int) -> str:
        return f'{self.symbol}#ensure{index}'

    def as_json(self) -> dict[str, object]:
        payload = {"symbol": self.symbol, "source": self.display}
        payload.update(self.loc.as_json())
        payload["claims"] = [
            {"claim_id": self.claim_id(index), **site.as_json()}
            for index, site in enumerate(self.ensures, start=1)
        ]
        return payload


@dataclass
class ModelInfo:
    """A `vv.model` that made it into the module."""

    symbol: str
    loc: ir.Loc
    operations: list[str] = field(default_factory=list)
    goals: list[models.ModelGoal] = field(default_factory=list)

    def as_json(self) -> dict[str, object]:
        payload: dict[str, object] = {
            "symbol": self.symbol,
            "operations": list(self.operations),
            "goals": [goal.as_json() for goal in self.goals],
        }
        payload.update(self.loc.as_json())
        return payload


@dataclass
class Extraction:
    """Everything one verification file lowers to."""

    verify_file: str
    module_text: str
    properties: list[PropertyInfo]
    functions: list[FunctionInfo]
    gaps: list[ir.Gap]
    source_files: list[str]
    models: list[ModelInfo] = field(default_factory=list)

    def gaps_for(self, property_name: str) -> list[ir.Gap]:
        return [gap for gap in self.gaps if gap.owner == property_name]

    def as_json(self) -> dict[str, object]:
        return {
            "verify_file": self.verify_file,
            "properties": [prop.as_json() for prop in self.properties],
            "functions": [function.as_json() for function in self.functions],
            "models": [model.as_json() for model in self.models],
            "gaps": [gap.as_json() for gap in self.gaps],
            "source_files": self.source_files,
        }


#===-----------------------------------------------------------------------===#
# DSL detection
#===-----------------------------------------------------------------------===#


def _decorator_dotted(node: ast.expr) -> str:
    target = node.func if isinstance(node, ast.Call) else node
    try:
        return symbols.dotted_name(target)
    except ValueError:
        return ""


def _property_decorator(node: ast.expr, dsl: lower.DSLBindings) -> str | None:
    """`"property"`, `"unsafe_property"` or None for a decorator."""
    dotted = _decorator_dotted(node)
    if not dotted:
        return None
    for kind in ("unsafe_property", "property"):
        if dsl.matches(dotted, kind):
            return kind
    return None


def _decorator_keyword(node: ast.expr, name: str) -> str | None:
    if not isinstance(node, ast.Call):
        return None
    for keyword in node.keywords:
        if keyword.arg == name and isinstance(keyword.value, ast.Constant):
            if isinstance(keyword.value.value, str):
                return keyword.value.value
    return None


def _ensure_clause_texts(function: ast.FunctionDef | ast.AsyncFunctionDef, dsl: lower.DSLBindings) -> list[str]:
    """Source text of every `v.ensure(...)` condition in a property body.

    The trusted scope's `contract` attribute has to name what the developer
    promises, so the text comes from the clauses themselves.
    """
    texts: list[str] = []
    for node in ast.walk(function):
        if not isinstance(node, ast.Call):
            continue
        try:
            dotted = symbols.dotted_name(node.func)
        except ValueError:
            continue
        if not dsl.matches(dotted, "ensure") or not node.args:
            continue
        texts.append(f"ensure {ast.unparse(node.args[0])}")
    return texts


def _property_label(node: ast.FunctionDef) -> str:
    for decorator in node.decorator_list:
        if not isinstance(decorator, ast.Call):
            continue
        for argument in decorator.args:
            if isinstance(argument, ast.Constant) and isinstance(argument.value, str):
                return argument.value
    return ""


#===-----------------------------------------------------------------------===#
# Function registry
#===-----------------------------------------------------------------------===#


class _Registry:
    """Allocates ``func.func`` symbols and drains the work queue.

    Functions are lowered on demand: a property pulls in the production
    functions it calls, and those pull in theirs.  Recursive calls get the
    already-allocated symbol, which is why symbols exist before bodies do.
    """

    def __init__(self) -> None:
        self._symbols: dict[tuple[str, str, str], str] = {}
        self._allocated: set[str] = set()
        self.pending: list[symbols.Function] = []
        #: Functions lowered as model steps (state in, state out).  Their
        #: symbols exist before the value-semantics lowering could claim them.
        self._state_functions: set[tuple[str, str, str]] = set()
        self._pre_emitted: set[str] = set()

    def reserve(self, function: symbols.Function) -> str:
        """Allocate a symbol without queueing a body (used for properties)."""
        key = (str(function.module.path), function.class_name or "", function.name)
        existing = self._symbols.get(key)
        if existing is not None:
            return existing
        base = function.name
        symbol = base
        suffix = 2
        while symbol in self._allocated:
            symbol = f"{base}_{suffix}"
            suffix += 1
        self._symbols[key] = symbol
        self._allocated.add(symbol)
        return symbol

    def symbol_for(self, function: symbols.Function) -> str:
        symbol = self.reserve(function)
        if symbol in self._pre_emitted:
            return symbol
        if not any(pending is function for pending in self.pending):
            self.pending.append(function)
        return symbol

    def claim_symbol(self, function: symbols.Function) -> str:
        """Reserve a symbol for a function the model lowering will emit."""
        return self.reserve(function)

    def mark_state_function(self, function: symbols.Function, symbol: str) -> None:
        key = (str(function.module.path), function.class_name or "", function.name)
        self._state_functions.add(key)
        self._pre_emitted.add(symbol)
        self.pending = [
            pending
            for pending in self.pending
            if (str(pending.module.path), pending.class_name or "", pending.name) != key
        ]

    def is_state_function(self, function: symbols.Function) -> bool:
        key = (str(function.module.path), function.class_name or "", function.name)
        return key in self._state_functions

    def claim_module_symbol(self, base: str) -> str:
        """A top-level symbol (a `vv.model`) that cannot collide with functions."""
        symbol = base
        suffix = 2
        while symbol in self._allocated:
            symbol = f"{base}_{suffix}"
            suffix += 1
        self._allocated.add(symbol)
        return symbol

    def drain(
        self,
        emit: "callable[[symbols.Function, str], None]",
    ) -> None:
        while self.pending:
            function = self.pending.pop(0)
            emit(function, self._symbols[(str(function.module.path), function.class_name or "", function.name)])


#===-----------------------------------------------------------------------===#
# Extraction
#===-----------------------------------------------------------------------===#


def resolve_optimize(optimize: bool | None = None) -> bool:
    """Whether Python's asserts-disabled mode is the target configuration.

    An explicit choice wins; otherwise the environment variable and the running
    interpreter's ``-O`` flag decide, because the emitted module must describe
    the code that would actually run (DESIGN §4.3).
    """
    if optimize is not None:
        return optimize
    configured = os.environ.get("VERYVERI_PYTHON_OPTIMIZE")
    if configured is not None:
        return configured.strip().lower() not in ("", "0", "false", "no", "off")
    return sys.flags.optimize > 0


_ENSURE_LINE = re.compile(r'^\s*vv\.ensure\s.*loc\("(.+)":(\d+):(\d+)\)\s*$')


def _ensure_sites(rendered: str) -> list[ir.Loc]:
    """Locations of the `vv.ensure` ops of one rendered function, in walk order."""
    sites: list[ir.Loc] = []
    for line in rendered.splitlines():
        match = _ENSURE_LINE.match(line)
        if match:
            sites.append(ir.Loc(match.group(1), int(match.group(2)), int(match.group(3))))
    return sites


def extract(verify_path: str | Path, optimize: bool | None = None) -> Extraction:
    """Lower one ``*.verify.py`` file into the shared ``vv`` module."""
    project = symbols.Project(verify_path)
    asserts_enabled = not resolve_optimize(optimize)
    verify = project.verify_module
    dsl = lower.collect_dsl(verify)
    gaps = ir.GapLog()
    module_emitter = ModuleEmitter()
    registry = _Registry()
    functions: list[FunctionInfo] = []

    # Import problems are gaps, not extraction failures: a property may not
    # use the missing name at all, and the design prefers partial results.
    for binding in verify.imports.values():
        if binding.error and not binding.module_name.startswith("veryveri"):
            gaps.add(
                f"{binding.error} for name {binding.local_name!r}",
                binding.loc,
                _MODULE_OWNER,
                "import",
            )

    def emit_function(function: symbols.Function, symbol: str) -> None:
        parameters, result = project.signature(function)
        _record_signature_gaps(project, gaps, function, symbol)
        declared = contract_module.parse(function)
        attributes: dict[str, str] = {}
        trust = None
        if declared is not None and declared.target:
            # The target decides which analysis owns the claim: a
            # `runtime_checked` declaration is checked by the guard analysis,
            # not handed to a solver.
            attributes["vv.target"] = declared.target
            if declared.target in ("unsafe_proved", "unsafe_bounded_proved"):
                clauses = [
                    f"require {ast.unparse(clause.expression)}"
                    for clause in declared.requires
                ] + [
                    f"ensure {ast.unparse(clause.expression)}"
                    for clause in declared.ensures
                ]
                trust = lower.TrustSpec(
                    contract="; ".join(clauses) or "declared unsafe contract",
                    reason=declared.reason or "declared unsafe contract",
                    loc=declared.loc or function.loc,
                )
        emitter = FunctionEmitter(
            symbol=symbol,
            parameters=parameters,
            result=result,
            loc=function.loc,
            attributes=attributes,
        )
        lowerer = lower.Lowerer(
            project=project,
            emitter=emitter,
            owner=symbol,
            gaps=gaps,
            registry=registry,
            dsl=dsl,
            module=function.module,
            result_type=result,
            is_property=False,
            contract=declared,
            optimize=not asserts_enabled,
            trust=trust,
        )
        lowerer.bind_parameters(parameters)
        lowerer.run(function.node.body)
        rendered = emitter.render()
        module_emitter.add(rendered)
        functions.append(
            FunctionInfo(
                symbol=symbol,
                display=function.display_name,
                loc=function.loc,
                ensures=_ensure_sites(rendered),
            )
        )

    properties: list[PropertyInfo] = []
    for node in verify.tree.body:
        if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            continue
        property_kind = None
        property_decorator = None
        for decorator in node.decorator_list:
            kind = _property_decorator(decorator, dsl)
            if kind is not None:
                property_kind, property_decorator = kind, decorator
                break
        if property_kind is None:
            continue
        function = symbols.Function(node.name, node, verify)
        symbol = registry.reserve(function)
        parameters, _ = project.signature(function)
        _record_signature_gaps(project, gaps, function, symbol)
        loc = ir.loc_of(verify.display, node)
        attributes = {"vv.property": _property_label(node)}
        trust = None
        if property_kind == "unsafe_property":
            # An unsafe property is an explicit premise: its `ensure` clauses
            # are declared, not proved, so they are wrapped in a trust scope
            # with the clauses as the contract and an unaudited status.
            attributes["vv.target"] = "unsafe_proved"
            clauses = _ensure_clause_texts(node, dsl)
            trust = lower.TrustSpec(
                contract="; ".join(clauses) or "declared unsafe property",
                reason=_decorator_keyword(property_decorator, "reason")
                or "declared unsafe property",
                loc=loc,
            )
        emitter = FunctionEmitter(
            symbol=symbol,
            parameters=parameters,
            result=None,
            loc=loc,
            attributes=attributes,
        )
        lowerer = lower.Lowerer(
            project=project,
            emitter=emitter,
            owner=symbol,
            gaps=gaps,
            registry=registry,
            dsl=dsl,
            module=verify,
            result_type=None,
            is_property=True,
            trust=trust,
        )
        if isinstance(node, ast.AsyncFunctionDef):
            lowerer.statement_gap("async property function", loc)
            emitter.return_value(None, None, loc)
        else:
            lowerer.bind_parameters(parameters)
            lowerer.run(node.body)
        module_emitter.add(emitter.render())
        properties.append(
            PropertyInfo(
                name=node.name,
                label=_property_label(node),
                loc=loc,
                has_claims=bool(_ensure_clause_texts(node, dsl)),
            )
        )

    # Model declarations are module-level units of their own: lower them to
    # `vv.model` plus the operation functions their bodies need.
    model_infos: list[ModelInfo] = []
    model_blocks = [node for node in verify.tree.body if models.is_model_block(node, dsl)]
    for index, block in enumerate(model_blocks):
        lowering = models.lower_model(project, verify, dsl, registry, gaps, block, index)
        if lowering is None:
            continue
        module_emitter.add(lowering.text)
        for text in lowering.functions:
            module_emitter.add(text)
        for symbol, display, loc in lowering.function_infos:
            functions.append(FunctionInfo(symbol=symbol, display=display, loc=loc))
        model_infos.append(
            ModelInfo(
                symbol=lowering.name,
                loc=lowering.loc or ir.loc_of(verify.display, block),
                operations=list(lowering.operations),
                goals=list(lowering.goals),
            )
        )

    # Anything at module level that is not an import, a function, a class or a
    # model is outside the analysed slice.  It is represented inside one
    # synthetic function so every gap has a real op and a real location instead
    # of living only in the JSON report.
    module_gaps = [
        statement
        for statement in verify.tree.body
        if not isinstance(
            statement,
            (ast.Import, ast.ImportFrom, ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef),
        )
        and not _is_docstring(statement)
        and not models.is_model_block(statement, dsl)
    ]
    if module_gaps:
        emitter = FunctionEmitter(
            symbol="__module_scope",
            parameters=[],
            result=None,
            loc=ir.loc_of(verify.display, module_gaps[0]),
        )
        for statement in module_gaps:
            description = _describe_module_statement(statement)
            emitter.line(
                f"%{emitter._counter} = vv.unsupported {{what = {ir.mlir_string(description)}}} "
                f": !vv.unknown {ir.loc_of(verify.display, statement).mlir()}"
            )
            gaps.add(description, ir.loc_of(verify.display, statement), _MODULE_SCOPE_SYMBOL, "statement")
        emitter.return_value(None, None, ir.loc_of(verify.display, module_gaps[-1]))
        module_emitter.add(emitter.render())

    registry.drain(emit_function)

    for prop in properties:
        prop.gaps = [gap for gap in gaps.items if gap.owner == prop.name]

    return Extraction(
        verify_file=verify.display,
        module_text=module_emitter.render(),
        properties=properties,
        functions=functions,
        gaps=gaps.items,
        source_files=[project.display_path(path) for path in project.modules],
        models=model_infos,
    )


_MODULE_OWNER = "__module_imports__"
_MODULE_SCOPE_SYMBOL = "__module_scope"


def _record_signature_gaps(
    project: symbols.Project,
    gaps: ir.GapLog,
    function: symbols.Function,
    owner: str,
) -> None:
    """Record parameters whose type the frontend had to leave as unknown.

    An unannotated parameter still yields ``!vv.unknown`` in the module, but the
    report must say why the claim may come back ``unknown`` instead of letting a
    missing annotation look like a checked one (DESIGN §5.2).
    """
    node = function.node
    for argument in [*node.args.posonlyargs, *node.args.args]:
        if argument.arg == "self" and function.class_name:
            continue
        loc = ir.loc_of(function.module.display, argument)
        if argument.annotation is None:
            gaps.add(f"parameter {argument.arg!r} has no type annotation", loc, owner, "type")
        elif project.annotation(function.module, argument.annotation).is_unknown:
            gaps.add(
                f"annotation of parameter {argument.arg!r} does not map to a shared type",
                loc,
                owner,
                "type",
            )
    if node.returns is None and any(
        isinstance(statement, ast.Return) and statement.value is not None
        for statement in ast.walk(node)
    ):
        gaps.add(
            "function returns a value but has no return annotation",
            ir.loc_of(function.module.display, node),
            owner,
            "type",
        )


def _is_docstring(statement: ast.stmt) -> bool:
    """A bare string statement is documentation, not an unmodelled action."""
    return (
        isinstance(statement, ast.Expr)
        and isinstance(statement.value, ast.Constant)
        and isinstance(statement.value.value, str)
    )


def _describe_module_statement(statement: ast.stmt) -> str:
    """A short, source-derived name for a module-level construct.

    Model declarations (``with v.model(...)``) are the interesting case: the
    dialect models them with ``vv.model``/``vv.operation``, but the first
    version of this frontend only lowers properties and production functions,
    so they must appear as an explicit gap rather than disappear.
    """
    if isinstance(statement, ast.With) and statement.items:
        context = statement.items[0].context_expr
        if isinstance(context, ast.Call):
            try:
                return f"module-level {symbols.dotted_name(context.func)} block"
            except ValueError:
                pass
        return "module-level with statement"
    try:
        text = ast.unparse(statement).splitlines()[0]
    except Exception:  # pragma: no cover - ast.unparse is total in practice
        text = ""
    return f"module-level {type(statement).__name__.lower()}: {text[:80]}".rstrip(": ")

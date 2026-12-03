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
from dataclasses import dataclass, field
from pathlib import Path

from . import ir, lower, symbols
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

    def as_json(self) -> dict[str, object]:
        payload = {"symbol": self.symbol, "source": self.display}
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

    def gaps_for(self, property_name: str) -> list[ir.Gap]:
        return [gap for gap in self.gaps if gap.owner == property_name]

    def as_json(self) -> dict[str, object]:
        return {
            "verify_file": self.verify_file,
            "properties": [prop.as_json() for prop in self.properties],
            "functions": [function.as_json() for function in self.functions],
            "gaps": [gap.as_json() for gap in self.gaps],
            "source_files": self.source_files,
        }


#===-----------------------------------------------------------------------===#
# DSL detection
#===-----------------------------------------------------------------------===#


@dataclass(frozen=True)
class DSLBindings:
    modules: frozenset[str] = frozenset()
    functions: tuple[tuple[str, str], ...] = ()

    def module_name(self, local: str) -> bool:
        return local in self.modules

    def function_name(self, local: str) -> str | None:
        for name, original in self.functions:
            if name == local:
                return original
        return None

    def matches(self, dotted: str, original: str) -> bool:
        """True when ``dotted`` is ``<dsl module>.v.<original>`` etc."""
        parts = dotted.split(".")
        if not parts or parts[-1] != original:
            return False
        if len(parts) == 1:
            return any(name == original for _, name in self.functions)
        root = parts[0]
        if root not in self.modules:
            return False
        return all(part == "v" for part in parts[1:-1])


def _collect_dsl(module: symbols.SourceModule) -> DSLBindings:
    """Find the local names that refer to ``veryveri`` and ``veryveri.v``."""
    modules: set[str] = set()
    functions: list[tuple[str, str]] = []
    for node in module.tree.body:
        if isinstance(node, ast.ImportFrom):
            base = node.module or ""
            if base == "veryveri":
                for alias in node.names:
                    if alias.name == "v":
                        modules.add(alias.asname or alias.name)
            elif base == "veryveri.v":
                for alias in node.names:
                    functions.append((alias.asname or alias.name, alias.name))
        elif isinstance(node, ast.Import):
            for alias in node.names:
                if alias.name in ("veryveri", "veryveri.v"):
                    local = alias.asname or alias.name.split(".")[0]
                    modules.add(local)
    return DSLBindings(frozenset(modules), tuple(functions))


def _decorator_dotted(node: ast.expr) -> str:
    target = node.func if isinstance(node, ast.Call) else node
    try:
        return symbols.dotted_name(target)
    except ValueError:
        return ""


def _is_property_decorator(node: ast.expr, dsl: DSLBindings) -> bool:
    dotted = _decorator_dotted(node)
    return bool(dotted) and dsl.matches(dotted, "property")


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
        key = (str(function.module.path), function.class_name or "", function.name)
        if function not in self.pending:
            self.pending.append(function)
        del key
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


def extract(verify_path: str | Path) -> Extraction:
    """Lower one ``*.verify.py`` file into the shared ``vv`` module."""
    project = symbols.Project(verify_path)
    verify = project.verify_module
    dsl = _collect_dsl(verify)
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
        emitter = FunctionEmitter(symbol=symbol, parameters=parameters, result=result, loc=function.loc)
        lowerer = lower.Lowerer(
            project=project,
            emitter=emitter,
            owner=symbol,
            gaps=gaps,
            registry=registry,
            dsl=lower.DSLBindings(modules=dsl.modules, functions=dsl.functions),
            module=function.module,
            result_type=result,
            is_property=False,
        )
        lowerer.bind_parameters(parameters)
        lowerer.run(function.node.body)
        module_emitter.add_function(emitter.render())
        functions.append(FunctionInfo(symbol=symbol, display=function.display_name, loc=function.loc))

    properties: list[PropertyInfo] = []
    for node in verify.tree.body:
        if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            continue
        if not any(_is_property_decorator(decorator, dsl) for decorator in node.decorator_list):
            continue
        function = symbols.Function(node.name, node, verify)
        symbol = registry.reserve(function)
        parameters, _ = project.signature(function)
        _record_signature_gaps(project, gaps, function, symbol)
        loc = ir.loc_of(verify.display, node)
        emitter = FunctionEmitter(
            symbol=symbol,
            parameters=parameters,
            result=None,
            loc=loc,
            attributes={"vv.property": _property_label(node)},
        )
        lowerer = lower.Lowerer(
            project=project,
            emitter=emitter,
            owner=symbol,
            gaps=gaps,
            registry=registry,
            dsl=lower.DSLBindings(modules=dsl.modules, functions=dsl.functions),
            module=verify,
            result_type=None,
            is_property=True,
        )
        if isinstance(node, ast.AsyncFunctionDef):
            lowerer.statement_gap("async property function", loc)
            emitter.return_value(None, None, loc)
        else:
            lowerer.bind_parameters(parameters)
            lowerer.run(node.body)
        module_emitter.add_function(emitter.render())
        properties.append(
            PropertyInfo(name=node.name, label=_property_label(node), loc=loc)
        )

    # Anything at module level that is not an import, a function or a class is
    # outside the property slice (model declarations, top-level setup).  It is
    # represented inside one synthetic function so every gap has a real op and
    # a real location instead of living only in the JSON report.
    module_gaps = [
        statement
        for statement in verify.tree.body
        if not isinstance(
            statement,
            (ast.Import, ast.ImportFrom, ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef),
        )
        and not _is_docstring(statement)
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
        module_emitter.add_function(emitter.render())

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

"""Static symbol table for a verification file and its production modules.

Nothing here imports or executes user code: modules are read as source and
parsed with :mod:`ast`.  The point is to answer three questions the lowering
cannot answer from one file alone:

* which production function does this name refer to (so ``vv.call`` can point
  at a symbol the core can analyse), or is it outside the analysed slice (so
  the call becomes ``vv.opaque_call``)?
* which dataclass/TypedDict does this annotation name, and what is its field
  schema at this source position?
* where does every imported name physically live, so a diagnostic and the
  emitted MLIR can name real files and lines?

Import resolution deliberately mirrors the interpreter's file lookup but
never its execution: relative imports resolve against the importing file, and
absolute names are searched in the verification file's directory, its package
root, and ``sys.path``.  A name that cannot be resolved is not an error on its
own — it becomes an explicit gap where it is used.
"""

from __future__ import annotations

import ast
import os
from dataclasses import dataclass, field
from pathlib import Path

from . import ir


class ExtractionError(Exception):
    """A problem that stops extraction (as opposed to a recorded gap)."""


#===-----------------------------------------------------------------------===#
# Symbols
#===-----------------------------------------------------------------------===#


@dataclass
class Function:
    """A module-level (or method) function parsed from source."""

    name: str
    node: ast.FunctionDef | ast.AsyncFunctionDef
    module: "SourceModule"
    class_name: str | None = None

    @property
    def display_name(self) -> str:
        if self.class_name:
            return f"{self.module.name}.{self.class_name}.{self.name}"
        return f"{self.module.name}.{self.name}"

    @property
    def loc(self) -> ir.Loc:
        return ir.loc_of(self.module.display, self.node)

    @property
    def is_async(self) -> bool:
        return isinstance(self.node, ast.AsyncFunctionDef)


@dataclass
class Record:
    """A dataclass or TypedDict declaration: a nominal record schema."""

    name: str
    node: ast.ClassDef
    module: "SourceModule"
    fields: list[tuple[str, ast.expr]] = field(default_factory=list)
    bases: list[ast.expr] = field(default_factory=list)
    style: str = "dataclass"

    @property
    def display_name(self) -> str:
        return f"{self.module.name}.{self.name}"

    @property
    def loc(self) -> ir.Loc:
        return ir.loc_of(self.module.display, self.node)


@dataclass(frozen=True)
class External:
    """A name whose implementation is outside the analysed slice."""

    display: str


@dataclass(frozen=True)
class ModuleRef:
    """A name bound to an imported module (``ledger`` in ``ledger.withdraw``)."""

    module: "SourceModule" = field(compare=False)


Symbol = Function | Record | External | ModuleRef


#===-----------------------------------------------------------------------===#
# Modules
#===-----------------------------------------------------------------------===#


@dataclass
class ImportBinding:
    """One ``import``/``from ... import`` name bound in a module."""

    local_name: str
    module_name: str
    level: int
    attr: str | None
    loc: ir.Loc
    resolved: SourceModule | None = None
    is_module: bool = False
    error: str | None = None
    #: Absolute imports outside the verification tree (stdlib, site-packages)
    #: are `External`, not errors: the design does not penetrate third-party
    #: implementations, it models the call as opaque.
    external: bool = False


@dataclass
class SourceModule:
    path: Path
    display: str
    name: str
    tree: ast.Module
    functions: dict[str, Function] = field(default_factory=dict)
    records: dict[str, Record] = field(default_factory=dict)
    imports: dict[str, ImportBinding] = field(default_factory=dict)
    #: Raw source text: contract comments live outside the AST.
    source: str = ""


#===-----------------------------------------------------------------------===#
# Project
#===-----------------------------------------------------------------------===#


class Project:
    """The set of modules reachable from one verification file."""

    def __init__(self, verify_path: str | Path) -> None:
        self.verify_path = Path(verify_path).resolve()
        self.root = self.verify_path.parent
        self.modules: dict[Path, SourceModule] = {}
        self._record_types: dict[tuple[Path, str], ir.VVType] = {}
        self._search_roots = self._compute_search_roots()
        self.verify_module = self.load(self.verify_path)

    # -- module loading -------------------------------------------------- #

    def _compute_search_roots(self) -> list[Path]:
        """Directories an absolute import may resolve in.

        Only the verification file's directory, its package root, and roots
        named by ``VERYVERI_SOURCE_ROOTS`` are searched.  ``sys.path`` is
        deliberately excluded: following it would pull stdlib and
        site-packages source into the analysed module, which the design lists
        as a non-goal (no third-party penetration) and which would let a
        standard-library implementation leak into a property's IR.
        """
        roots: list[Path] = []
        package_root = self.root
        while (package_root / "__init__.py").is_file():
            package_root = package_root.parent
        candidates = [self.root, package_root]
        for entry in os.environ.get("VERYVERI_SOURCE_ROOTS", "").split(os.pathsep):
            if entry:
                candidates.append(Path(entry))
        for candidate in candidates:
            if candidate.is_dir() and candidate not in roots:
                roots.append(candidate)
        return roots

    def display_path(self, path: Path) -> str:
        """Path as written in diagnostics: relative to CWD when possible."""
        try:
            return path.resolve().relative_to(Path.cwd()).as_posix()
        except ValueError:
            return path.as_posix()

    def load(self, path: Path) -> SourceModule:
        path = path.resolve()
        if path in self.modules:
            return self.modules[path]
        try:
            source = path.read_text(encoding="utf-8")
        except OSError as error:
            raise ExtractionError(f"cannot read {path}: {error}") from error
        try:
            tree = ast.parse(source, filename=str(path))
        except SyntaxError as error:
            # SyntaxError exposes 1-based `offset`, not `colno`; using the
            # wrong attribute here would turn a source error into a frontend
            # crash during pytest collection.
            raise ExtractionError(
                f"{self.display_path(path)}:{error.lineno}:{error.offset or 1}: {error.msg}"
            ) from error
        module = SourceModule(
            path=path,
            display=self.display_path(path),
            name=path.stem,
            tree=tree,
            source=source,
        )
        # Register before indexing so a recursive import sees the same object.
        self.modules[path] = module
        self._index(module)
        return module

    def _index(self, module: SourceModule) -> None:
        for node in module.tree.body:
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                module.functions[node.name] = Function(node.name, node, module)
            elif isinstance(node, ast.ClassDef):
                style = _record_style(node)
                if style is not None:
                    module.records[node.name] = Record(
                        node.name,
                        node,
                        module,
                        fields=_class_fields(node),
                        bases=[base for base in node.bases],
                        style=style,
                    )
            elif isinstance(node, ast.Import):
                for alias in node.names:
                    local = alias.asname or alias.name.split(".")[0]
                    binding = ImportBinding(
                        local_name=local,
                        module_name=alias.name if not alias.asname else alias.name,
                        level=0,
                        attr=None,
                        loc=ir.loc_of(module.display, node),
                        is_module=True,
                    )
                    self._resolve_binding(module, binding)
                    module.imports[local] = binding
            elif isinstance(node, ast.ImportFrom):
                base = node.module or ""
                for alias in node.names:
                    if alias.name == "*":
                        # Star imports are not statically nameable; record the
                        # gap at the import and leave the names unresolved.
                        continue
                    local = alias.asname or alias.name
                    binding = ImportBinding(
                        local_name=local,
                        module_name=base,
                        level=node.level,
                        attr=alias.name,
                        loc=ir.loc_of(module.display, node),
                    )
                    self._resolve_binding(module, binding)
                    module.imports[local] = binding

    def _resolve_binding(self, module: SourceModule, binding: ImportBinding) -> None:
        path = self.module_path(binding.module_name, binding.level, module.path)
        if path is None:
            if binding.level:
                binding.error = (
                    f"cannot resolve relative module {'.' * binding.level}{binding.module_name}"
                )
            elif binding.module_name.split(".")[0] in ("veryveri",):
                # The DSL package is not a production module.
                binding.external = True
            else:
                binding.external = True
            return
        try:
            binding.resolved = self.load(path)
        except ExtractionError as error:
            binding.error = str(error)

    def module_path(self, name: str, level: int, importer: Path) -> Path | None:
        parts = [part for part in name.split(".") if part]
        if level:
            base = importer.parent
            for _ in range(level - 1):
                if base.parent == base:
                    return None
                base = base.parent
            candidate = base.joinpath(*parts) if parts else base
            return _module_file(candidate)
        for root in self._search_roots:
            candidate = root.joinpath(*parts) if parts else root
            found = _module_file(candidate)
            if found is not None:
                return found
        return None

    # -- name resolution ------------------------------------------------- #

    def resolve(self, module: SourceModule, name: str) -> Symbol | None:
        """Resolve a bare name as seen from ``module``.

        A name imported from a module outside the analysed tree becomes an
        :class:`External` symbol so the lowering can emit ``vv.opaque_call``
        with a stable qualified name.  A name whose import could not be
        resolved at all stays unresolved; the use site records the gap.
        """
        binding = module.imports.get(name)
        if binding is not None:
            if binding.resolved is None:
                if not binding.external:
                    return None
                if binding.attr is not None:
                    return External(f"{binding.module_name}.{binding.attr}".lstrip("."))
                return External(binding.module_name)
            if binding.is_module or binding.attr is None:
                return ModuleRef(binding.resolved)
            return self.resolve_in(binding.resolved, binding.attr)
        if name in module.functions:
            return module.functions[name]
        if name in module.records:
            return module.records[name]
        return None

    def resolve_in(self, module: SourceModule, path: str) -> Symbol | None:
        """Resolve a dotted attribute chain ``a.b.c`` inside ``module``."""
        parts = path.split(".")
        symbol: Symbol | None = self.resolve(module, parts[0])
        for part in parts[1:]:
            if not isinstance(symbol, ModuleRef):
                return None
            binding = symbol.module.imports.get(part)
            if binding is not None and binding.resolved is not None:
                if binding.is_module or binding.attr is None:
                    symbol = ModuleRef(binding.resolved)
                else:
                    symbol = self.resolve_in(binding.resolved, binding.attr)
                continue
            if part in symbol.module.functions:
                symbol = symbol.module.functions[part]
            elif part in symbol.module.records:
                symbol = symbol.module.records[part]
            else:
                return None
        return symbol

    def resolve_call(self, module: SourceModule, func: ast.expr) -> Symbol | None:
        """Resolve a call target expression to a symbol, if it has one."""
        if isinstance(func, ast.Name):
            return self.resolve(module, func.id)
        if isinstance(func, ast.Attribute):
            try:
                dotted = dotted_name(func)
            except ValueError:
                return None
            return self.resolve_in(module, dotted)
        return None

    # -- types ----------------------------------------------------------- #

    def record_type(self, record: Record, seen: frozenset[tuple[Path, str]] | None = None) -> ir.VVType:
        """Record schema, memoised; recursive schemas become a type gap."""
        key = (record.module.path, record.name)
        if key in self._record_types:
            return self._record_types[key]
        if seen is None:
            seen = frozenset()
        if key in seen:
            # The dialect has no nominal record reference yet, so a recursive
            # schema cannot be spelled without expanding forever.
            return ir.UNKNOWN
        seen = seen | {key}
        fields: list[tuple[str, ir.VVType]] = []
        for base in record.bases:
            base_symbol = self.annotation_symbol(record.module, base)
            if isinstance(base_symbol, Record):
                base_type = self.record_type(base_symbol, seen)
                if base_type.kind == "record":
                    fields.extend(base_type.fields)
        for name, annotation in record.fields:
            fields.append((name, self.annotation(record.module, annotation, seen)))
        # Dataclass inheritance may repeat a field; the child declaration wins.
        deduped: dict[str, ir.VVType] = {}
        for name, type_ in fields:
            deduped[name] = type_
        value = ir.record_type(list(deduped.items()), style=record.style)
        self._record_types[key] = value
        return value

    def annotation_symbol(self, module: SourceModule, node: ast.expr) -> Symbol | None:
        """Resolve an annotation expression to a declared record, if it is one."""
        if isinstance(node, ast.Name):
            return self.resolve(module, node.id)
        if isinstance(node, ast.Attribute):
            try:
                return self.resolve_in(module, dotted_name(node))
            except ValueError:
                return None
        return None

    def annotation(
        self,
        module: SourceModule,
        node: ast.expr,
        seen: frozenset[tuple[Path, str]] | None = None,
    ) -> ir.VVType:
        """Derive the shared-IR type of a Python annotation.

        Unknown shapes produce ``!vv.unknown`` (a recorded inference gap), never
        a plausible-looking concrete type: the design forbids turning a missing
        type into a stronger claim than the source supports.
        """
        if isinstance(node, ast.Constant):
            if isinstance(node.value, str):
                return self.annotation_from_text(module, node.value, seen)
            return ir.UNKNOWN
        if isinstance(node, ast.Name):
            return self._annotation_name(module, node.id, seen)
        if isinstance(node, ast.Attribute):
            try:
                display = dotted_name(node)
            except ValueError:
                return ir.UNKNOWN
            return self._annotation_name(module, display.rsplit(".", 1)[-1], seen)
        if isinstance(node, ast.Subscript):
            return self._annotation_subscript(module, node, seen)
        if isinstance(node, ast.BinOp) and isinstance(node.op, ast.BitOr):
            left = self.annotation(module, node.left, seen)
            right = self.annotation(module, node.right, seen)
            if right.is_unknown and isinstance(node.right, ast.Constant) and node.right.value is None:
                return ir.option_type(left)
            if left.is_unknown:
                return ir.option_type(right) if right.kind != "void" else right
            return ir.UNKNOWN
        return ir.UNKNOWN

    def annotation_from_text(
        self,
        module: SourceModule,
        text: str,
        seen: frozenset[tuple[Path, str]] | None = None,
    ) -> ir.VVType:
        try:
            parsed = ast.parse(text, mode="eval").body
        except SyntaxError:
            return ir.UNKNOWN
        return self.annotation(module, parsed, seen)

    def _annotation_name(
        self,
        module: SourceModule,
        name: str,
        seen: frozenset[tuple[Path, str]] | None,
    ) -> ir.VVType:
        if name == "int":
            return ir.INT
        if name == "bool":
            return ir.BOOL
        if name == "str":
            return ir.STRING
        if name == "bytes":
            return ir.BYTES
        if name == "None":
            return ir.VOID
        if name in ("list", "List", "Sequence", "Iterable", "MutableSequence", "tuple", "Tuple"):
            return ir.seq_type(ir.UNKNOWN)
        if name in ("dict", "Dict", "Mapping", "MutableMapping"):
            return ir.map_type(ir.UNKNOWN, ir.UNKNOWN)
        if name in ("set", "Set", "frozenset", "FrozenSet", "AbstractSet"):
            return ir.set_type(ir.UNKNOWN)
        if name in ("Any", "object", "float", "complex"):
            # `float`/`complex` have no vv type; keeping them unknown is more
            # honest than pretending !vv.int semantics would apply.
            return ir.UNKNOWN
        symbol = self.resolve(module, name)
        if isinstance(symbol, Record):
            return self.record_type(symbol, seen)
        return ir.UNKNOWN

    def _annotation_subscript(
        self,
        module: SourceModule,
        node: ast.Subscript,
        seen: frozenset[tuple[Path, str]] | None,
    ) -> ir.VVType:
        base = node.value
        name = ""
        if isinstance(base, ast.Name):
            name = base.id
        elif isinstance(base, ast.Attribute):
            try:
                name = dotted_name(base).rsplit(".", 1)[-1]
            except ValueError:
                name = ""
        slice_node = node.slice
        arguments: list[ast.expr]
        if isinstance(slice_node, ast.Tuple):
            arguments = list(slice_node.elts)
        else:
            arguments = [slice_node]
        if name in ("list", "List", "Sequence", "Iterable", "MutableSequence", "tuple", "Tuple"):
            if name in ("tuple", "Tuple") and len(arguments) != 1:
                return ir.UNKNOWN
            return ir.seq_type(self.annotation(module, arguments[0], seen))
        if name in ("dict", "Dict", "Mapping", "MutableMapping"):
            if len(arguments) != 2:
                return ir.UNKNOWN
            return ir.map_type(
                self.annotation(module, arguments[0], seen),
                self.annotation(module, arguments[1], seen),
            )
        if name in ("set", "Set", "frozenset", "FrozenSet", "AbstractSet"):
            return ir.set_type(self.annotation(module, arguments[0], seen))
        if name in ("Optional",):
            return ir.option_type(self.annotation(module, arguments[0], seen))
        if name in ("Literal",):
            return _literal_type(arguments)
        if name in ("ClassVar", "Final", "Annotated"):
            return self.annotation(module, arguments[0], seen)
        return ir.UNKNOWN

    def signature(self, function: Function) -> tuple[list[tuple[str, ir.VVType]], ir.VVType | None]:
        """Parameter types and result type of a function, from annotations."""
        node = function.node
        parameters: list[tuple[str, ir.VVType]] = []
        arguments = [*node.args.posonlyargs, *node.args.args]
        for argument in arguments:
            if argument.arg == "self" and function.class_name:
                continue
            parameters.append(
                (
                    argument.arg,
                    self.annotation(function.module, argument.annotation)
                    if argument.annotation is not None
                    else ir.UNKNOWN,
                )
            )
        if node.args.vararg or node.args.kwarg:
            # Variadic parameters cannot be expressed as a fixed vv signature;
            # the caller records the gap where the function is analysed.
            pass
        if node.returns is None:
            result: ir.VVType | None = ir.VOID
        else:
            result = self.annotation(function.module, node.returns)
            if result.is_void:
                result = None
        return parameters, result


#===-----------------------------------------------------------------------===#
# Helpers
#===-----------------------------------------------------------------------===#


def _module_file(candidate: Path) -> Path | None:
    if candidate.suffix == ".py" and candidate.is_file():
        return candidate
    file_candidate = candidate.with_suffix(candidate.suffix + ".py") if candidate.suffix else candidate.with_suffix(".py")
    if file_candidate.is_file():
        return file_candidate
    init = candidate / "__init__.py"
    if init.is_file():
        return init
    return None


def dotted_name(node: ast.expr) -> str:
    parts: list[str] = []
    current: ast.expr = node
    while isinstance(current, ast.Attribute):
        parts.append(current.attr)
        current = current.value
    if not isinstance(current, ast.Name):
        raise ValueError("not a dotted name")
    parts.append(current.id)
    return ".".join(reversed(parts))


def _decorator_name(node: ast.expr) -> str:
    try:
        return dotted_name(node.func if isinstance(node, ast.Call) else node)
    except ValueError:
        return ""


def _record_style(node: ast.ClassDef) -> str | None:
    """Record kind of a class, or None when it is not a record at all."""
    for base in node.bases:
        try:
            name = dotted_name(base).rsplit(".", 1)[-1]
        except ValueError:
            continue
        if name == "TypedDict":
            return "typeddict"
        if name == "NamedTuple":
            # NamedTuple has runtime constructors the slice does not model;
            # treating it as a dataclass would over-claim.
            return None
    for decorator in node.decorator_list:
        name = _decorator_name(decorator).rsplit(".", 1)[-1]
        if name == "dataclass":
            return "dataclass"
    return None


def _class_fields(node: ast.ClassDef) -> list[tuple[str, ast.expr]]:
    fields: list[tuple[str, ast.expr]] = []
    for statement in node.body:
        if not isinstance(statement, ast.AnnAssign):
            continue
        if not isinstance(statement.target, ast.Name):
            continue
        annotation = statement.annotation
        if _is_class_var(annotation):
            continue
        fields.append((statement.target.id, annotation))
    return fields


def _is_class_var(node: ast.expr) -> bool:
    if isinstance(node, ast.Subscript):
        base = node.value
    else:
        base = node
    try:
        name = dotted_name(base).rsplit(".", 1)[-1]
    except ValueError:
        return False
    return name in ("ClassVar",)


def _literal_type(arguments: list[ast.expr]) -> ir.VVType:
    kinds: set[str] = set()
    for argument in arguments:
        if isinstance(argument, ast.Constant):
            if isinstance(argument.value, bool):
                kinds.add("bool")
            elif isinstance(argument.value, int):
                kinds.add("int")
            elif isinstance(argument.value, str):
                kinds.add("string")
            elif isinstance(argument.value, bytes):
                kinds.add("bytes")
            else:
                kinds.add("unknown")
        else:
            kinds.add("unknown")
    if len(kinds) != 1:
        return ir.UNKNOWN
    kind = kinds.pop()
    return {
        "bool": ir.BOOL,
        "int": ir.INT,
        "string": ir.STRING,
        "bytes": ir.BYTES,
        "unknown": ir.UNKNOWN,
    }[kind]

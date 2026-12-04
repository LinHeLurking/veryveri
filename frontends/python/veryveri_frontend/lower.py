"""Lower Python ``ast`` nodes to the shared ``vv`` dialect.

The supported slice is deliberately small (DESIGN §8.3): literals, names,
arithmetic, comparisons, short-circuit boolean operators, conditional
expressions, record field access, indexing, ``len``, calls, and
``all``/``any`` over ``range``/sequence generators.  Everything else becomes
``vv.unsupported`` plus a gap record that names the construct and its exact
position — the one thing this dialect must never do is drop a construct
silently (DESIGN §8.2).

Evaluation order is not reconstructed later: each node emits its ops in the
order Python evaluates them, and short-circuit operators become ``scf.if``
regions so the untaken branch's operations exist only inside that region.
"""

from __future__ import annotations

import ast
import builtins
import copy
from dataclasses import dataclass
from typing import Callable, Protocol

from . import contract as contract_module
from . import exceptions, folds, ir, searches, sequences, symbols
from .emitter import FunctionEmitter


class FunctionRegistry(Protocol):
    """Everything the lowering needs from the module being assembled."""

    def symbol_for(self, function: symbols.Function) -> str:
        """Symbol of the ``func.func`` that analyses ``function``."""


@dataclass(frozen=True)
class TrustSpec:
    """An explicit trusted boundary the developer declares.

    The scope is a premise, not evidence: the core records its contract,
    location and audit state and lets the trust policy decide whether anything
    may rely on it (DESIGN §6.6).  A first declaration is unaudited, so the
    default status is `pending`.
    """

    contract: str
    reason: str
    loc: ir.Loc
    audit_status: str = "pending"
    audit_digest: str | None = None


@dataclass(frozen=True)
class Value:
    """One SSA value and the shared-IR type it carries."""

    ssa: str | None
    type: ir.VVType

    @property
    def is_void(self) -> bool:
        return self.ssa is None or self.type.is_void


VALUE_VOID = Value(None, ir.VOID)


@dataclass(frozen=True)
class DSLBindings:
    """Local names that refer to the ``veryveri`` DSL.

    The extractor discovers them from the import statements; both the property
    lowering and the model lowering use this one description so `v.require` is
    recognised the same way no matter which file or block it appears in.
    """

    modules: frozenset[str] = frozenset()
    functions: tuple[tuple[str, str], ...] = ()

    def function_name(self, name: str) -> str | None:
        for local, original in self.functions:
            if local == name:
                return original
        return None

    def matches(self, dotted: str, original: str) -> bool:
        """True when ``dotted`` names ``original`` through a DSL alias."""
        parts = dotted.split(".")
        if not parts or parts[-1] != original:
            return False
        if len(parts) == 1:
            return any(name == original for _, name in self.functions)
        if parts[0] not in self.modules:
            return False
        return all(part == "v" for part in parts[1:-1])


#: DSL entry points the first version understands in expression/statement
#: position.  ``property`` is handled by extraction, not lowering.
DSL_EXPRESSIONS = {"require", "ensure", "snapshot", "old"}
DSL_MODEL = {"model", "operation", "invariant", "temporal", "leads_to", "weak_fair", "env_action"}


def collect_dsl(module) -> DSLBindings:
    """Find the local names a module binds to ``veryveri`` / ``veryveri.v``."""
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
                    modules.add(alias.asname or alias.name.split(".")[0])
    return DSLBindings(frozenset(modules), tuple(functions))


class Lowerer(
    searches.SearchLowering,
    exceptions.TryLowering,
    sequences.SequenceLowering,
    folds.FoldLowering,
):
    """Lowers one function body into a ``FunctionEmitter``."""

    def __init__(
        self,
        project: symbols.Project,
        emitter: FunctionEmitter,
        owner: str,
        gaps: ir.GapLog,
        registry: FunctionRegistry,
        dsl: DSLBindings,
        module: symbols.SourceModule,
        result_type: ir.VVType | None,
        is_property: bool,
        contract: "contract_module.Contract | None" = None,
        optimize: bool = False,
        trust: TrustSpec | None = None,
    ) -> None:
        self.project = project
        self.emitter = emitter
        self.owner = owner
        self.gaps = gaps
        self.registry = registry
        self.dsl = dsl
        self.module = module
        self.result_type = result_type
        self.is_property = is_property
        self.contract = contract
        #: The asserts-disabled configuration (`python -O`): an `assert` no
        #: longer runs, so it must not be emitted as a guard.
        self.optimize = optimize
        self.env: dict[str, Value] = {}
        self._snapshots: dict[str, str] = {}
        #: Entry-time captures for `old(...)` in contract clauses, keyed by the
        #: argument's AST.  The snapshot is taken once, at entry; `vv.old` is
        #: emitted where the clause is, so the clause sees the entry value.
        self._entry_snapshots: dict[str, tuple[str, ir.VVType]] = {}
        self._returned = False
        #: An exit guard is only an exit guard immediately before the return,
        #: but the `vv.ensure` it establishes must be emitted *before* it.
        self._pending_exit_guard: tuple[Value, ir.Loc, str] | None = None
        #: `ensure ... on reject` clauses are emitted once, on the rejection path.
        self._reject_emitted = False
        #: A trusted scope around the function body; the `return` stays outside
        #: the region because a function terminator cannot be nested.
        self.trust = trust
        self._deferred_return: tuple[str | None, ir.VVType | None, ir.Loc] | None = None
        #: Branch lowering state.  A name assigned inside one branch is not a
        #: value after the `if`: Python only defines it on that path.
        self._branch_depth = 0
        self._touch_stack: list[set[str]] = []
        self._branch_return = False
        self._unsound_flow = False
        self._init_sequences()
        # Set when a loop with an early return was not modelled: what the
        # function returns afterwards is unknown, not the fall-through value.
        self._poisoned_return = None
        #: Pure expressions memoised by their SSA-normalised form.  Guard
        #: analysis compares clauses by value identity, so writing the same
        #: condition twice must reuse the same SSA value instead of a
        #: structurally equal new one.
        self._expression_cache: dict[str, Value] = {}

    #===-------------------------------------------------------------------===#
    # Entry points
    #===-------------------------------------------------------------------===#

    def bind_parameters(self, parameters: list[tuple[str, ir.VVType]]) -> None:
        for index, (name, type_) in enumerate(parameters):
            self.env[name] = Value(self.emitter.argument(index), type_)
            self._param_names.add(name)

    def run(self, body: list[ast.stmt]) -> None:
        # Terminal branches of the `if ...: return a` / `return b` shape are one
        # returning expression; the rewrite keeps the paths modelable.  A
        # function with a contract keeps its branch shapes: there a `return` is
        # a rejection convention the guard lowering has to see.
        if self.contract is None and self.result_type is not None:
            body = _merge_tail_returns(body)
        # Parameters are the result of a bound method when `self` is implicit;
        # either way, only a list built in this function has no other alias.
        self._scan_escapes(body)
        if self.trust is not None:
            self._open_trust_scope()
        if self.contract is not None:
            self._emit_entry_snapshots()
            self._emit_contract_requires()
        for position, statement in enumerate(body):
            if self._try_caught_statement(statement, body[position + 1:]):
                # The handler's `return` is the last statement it consumes.
                break
            next_statement = body[position + 1] if position + 1 < len(body) else None
            self.statement(statement, next_statement=next_statement)
            if self._returned:
                # Anything after a return in the same block is unreachable; a
                # silently dropped tail would be a coverage claim, so it is a
                # gap like any other unmodelled construct.
                for unreachable in body[position + 1:]:
                    self.statement_gap(
                        "unreachable statement", ir.loc_of(self.module.display, unreachable)
                    )
                break
            if self._unsound_flow:
                # A branch returned, so the rest of the body only runs on some
                # paths; without a control-flow merge the remainder is a gap.
                for remaining in body[position + 1:]:
                    self.statement_gap(
                        "statement after a conditional return",
                        ir.loc_of(self.module.display, remaining),
                    )
                break
        if self.trust is not None:
            self._close_trust_scope()
        if self._deferred_return is not None:
            ssa, type_, loc = self._deferred_return
            self.emitter.return_value(ssa, type_, loc)
            return
        if self._returned:
            return
        if self.result_type is not None:
            # A function annotated to return a value without a visible return
            # (for example because the return lives in an unsupported branch)
            # still has to produce a valid module; the value is explicitly a
            # gap rather than a fabricated result.
            loc = ir.loc_of(self.module.display, body[0]) if body else ir.Loc(self.module.display, 1, 1)
            gap = self.gap_value(
                "return path outside the analysed slice", loc, self.result_type, "statement"
            )
            if self.contract is not None:
                # The clauses still become claims, so the report says the path
                # was not analysed instead of dropping the obligation.
                self.env["result"] = gap
                self._emit_contract_ensures(gap, loc, emit_guard=False)
            self.emitter.return_value(gap.ssa, gap.type, loc)
            self._returned = True
        else:
            loc = ir.loc_of(self.module.display, body[-1]) if body else ir.Loc(self.module.display, 1, 1)
            self.emitter.return_value(None, None, loc)

    #===-------------------------------------------------------------------===#
    # Trusted declarations
    #===-------------------------------------------------------------------===#

    def _open_trust_scope(self) -> None:
        assert self.trust is not None
        attributes = [
            f"contract = {ir.mlir_string(self.trust.contract)}",
            f"reason = {ir.mlir_string(self.trust.reason)}",
            f"audit_status = {ir.mlir_string(self.trust.audit_status)}",
        ]
        if self.trust.audit_digest:
            attributes.append(f"audit_digest = {ir.mlir_string(self.trust.audit_digest)}")
        rendered = ", ".join(attributes)
        self.emitter.line(f"vv.trust_scope attributes {{{rendered}}} {{")
        self.emitter.reindent()

    def _close_trust_scope(self) -> None:
        assert self.trust is not None
        self.emitter.line("vv.yield")
        self.emitter.dedent()
        self.emitter.line(f"}} {self.trust.loc.mlir()}")

    #===-------------------------------------------------------------------===#
    # Statements
    #===-------------------------------------------------------------------===#

    def statement(self, node: ast.stmt, next_statement: ast.stmt | None = None) -> None:
        if isinstance(node, ast.Assign):
            self._assign(node)
        elif isinstance(node, ast.AnnAssign):
            self._ann_assign(node)
        elif isinstance(node, ast.Return):
            self._return(node)
        elif isinstance(node, ast.Expr):
            if isinstance(node.value, ast.Constant) and isinstance(node.value.value, str):
                # A bare string statement is a docstring, not an action.
                return
            if self._append_statement(node):
                return
            self.expr(node.value)
        elif isinstance(node, (ast.Pass, ast.Import, ast.ImportFrom)):
            return
        elif isinstance(node, ast.Assert):
            self._assert_statement(node, next_statement)
        elif isinstance(node, ast.If):
            if not self._guard_statement(node, next_statement):
                self._if_statement(node)
        elif isinstance(node, ast.For):
            self._for_statement(node)
        elif isinstance(node, (ast.AsyncFor, ast.While)):
            self.statement_gap(f"{type(node).__name__.lower()} statement", ir.loc_of(self.module.display, node))
        elif isinstance(node, ast.With):
            self.statement_gap("with statement", ir.loc_of(self.module.display, node))
        elif isinstance(node, ast.Try):
            self.statement_gap("try statement", ir.loc_of(self.module.display, node))
        elif isinstance(node, ast.AugAssign):
            self._aug_assign(node)
        elif isinstance(node, ast.Raise):
            self.statement_gap("raise statement", ir.loc_of(self.module.display, node))
        elif isinstance(node, (ast.Global, ast.Nonlocal)):
            self.statement_gap(f"{type(node).__name__.lower()} declaration", ir.loc_of(self.module.display, node))
        elif isinstance(node, ast.Delete):
            self.statement_gap("del statement", ir.loc_of(self.module.display, node))
        elif isinstance(node, ast.Match):
            self.statement_gap("match statement", ir.loc_of(self.module.display, node))
        else:
            self.statement_gap(type(node).__name__, ir.loc_of(self.module.display, node))

    def _assign(self, node: ast.Assign) -> None:
        loc = ir.loc_of(self.module.display, node)
        value = self.expr(node.value)
        if (
            len(node.targets) == 1
            and isinstance(node.targets[0], ast.Attribute)
            and isinstance(node.targets[0].value, ast.Name)
            and isinstance(self.env.get(node.targets[0].value.id), Value)
            and self.env[node.targets[0].value.id].type.kind == "record"
        ):
            self._store_field(node.targets[0], value, loc)
            return
        if len(node.targets) == 1 and isinstance(node.targets[0], ast.Name):
            self.env[node.targets[0].id] = value
            self._touch(node.targets[0].id)
            self._note_binding(node.targets[0].id, node.value, value)
            return
        if all(isinstance(target, ast.Name) for target in node.targets):
            for target in node.targets:
                self.env[target.id] = value
                self._touch(target.id)
            return
        for target in node.targets:
            if isinstance(target, ast.Attribute):
                # Field mutation is outside the value-semantics slice; the gap
                # keeps the claim from inheriting an unchanged-state claim.
                self.statement_gap("attribute assignment", ir.loc_of(self.module.display, target))
            elif isinstance(target, (ast.Tuple, ast.List)):
                self.statement_gap("tuple/list assignment", ir.loc_of(self.module.display, target))
            elif not isinstance(target, ast.Name):
                self.statement_gap("assignment target", ir.loc_of(self.module.display, target))
        del loc

    def _aug_assign(self, node: ast.AugAssign) -> None:
        loc = ir.loc_of(self.module.display, node)
        if isinstance(node.target, ast.Name):
            current = self._name(node.target, loc)
            step = ast.copy_location(
                ast.BinOp(left=ast.copy_location(ast.Name(id=node.target.id, ctx=ast.Load()), node), op=node.op, right=node.value),
                node,
            )
            value = self.expr(step)
            del current
            self.env[node.target.id] = value
            self._touch(node.target.id)
            self._note_binding(node.target.id, node.value, value)
            return
        if isinstance(node.target, ast.Attribute) and isinstance(node.target.value, ast.Name):
            base = self.env.get(node.target.value.id)
            if base is not None and base.type.kind == "record":
                field_type = base.type.field_type(node.target.attr)
                if field_type is None:
                    self.statement_gap("augmented assignment to an unknown field", loc)
                    return
                field_ssa = self.emitter.emit_ssa(
                    f"vv.field {base.ssa} {{field = {ir.mlir_string(node.target.attr)}}} : "
                    f"{base.type.text} -> {field_type.text} {loc.mlir()}"
                )
                current = Value(field_ssa, field_type)
                step = ast.copy_location(
                    ast.BinOp(
                        left=ast.copy_location(ast.Name(id="__field__", ctx=ast.Load()), node),
                        op=node.op,
                        right=node.value,
                    ),
                    node,
                )
                previous = self.env.get("__field__")
                self.env["__field__"] = current
                try:
                    value = self.expr(step)
                finally:
                    if previous is None:
                        self.env.pop("__field__", None)
                    else:
                        self.env["__field__"] = previous
                self._store_field(node.target, value, loc)
                return
        self.statement_gap("augmented assignment", loc)

    def _store_field(self, target: ast.Attribute, value: Value, loc: ir.Loc) -> None:
        """`account.balance = v` as a rebuilt record bound to the local name."""
        assert isinstance(target.value, ast.Name)
        name = target.value.id
        base = self.env[name]
        field_type = base.type.field_type(target.attr)
        if field_type is None:
            self.gap_value(
                f"field {target.attr!r} of {base.type.text}", loc, ir.UNKNOWN, "statement"
            )
            return
        if value.type.text != field_type.text and not value.type.is_unknown:
            self.gap_value(
                f"field {target.attr!r} gets {value.type.text}, expected {field_type.text}",
                loc,
                base.type,
                "type",
                source=value,
            )
            return
        operands: list[str] = []
        fields: list[str] = []
        for field in base.type.field_names():
            if field == target.attr:
                operands.append(value.ssa)
            else:
                known = base.type.field_type(field) or ir.UNKNOWN
                operands.append(
                    self.emitter.emit_ssa(
                        f"vv.field {base.ssa} {{field = {ir.mlir_string(field)}}} : "
                        f"{base.type.text} -> {known.text} {loc.mlir()}"
                    )
                )
            fields.append(field)
        types = ", ".join(
            value.type.text if field == target.attr else (base.type.field_type(field) or ir.UNKNOWN).text
            for field in fields
        )
        rendered = ", ".join(ir.mlir_string(field) for field in fields)
        ssa = self.emitter.emit_ssa(
            f"vv.construct({', '.join(operands)}) {{fields = [{rendered}]}} : "
            f"({types}) -> {base.type.text} {loc.mlir()}"
        )
        self.env[name] = Value(ssa, base.type)
        self._touch(name)
        self._note_binding(name, None, self.env[name])

    def _ann_assign(self, node: ast.AnnAssign) -> None:
        if node.value is None:
            return
        declared = self.project.annotation(self.module, node.annotation)
        value = self.expr_expected(node.value, declared)
        if isinstance(node.target, ast.Name):
            if declared.kind != "unknown" and declared.text != value.type.text:
                self.gaps.add(
                    f"declared type {declared.text} does not match {value.type.text}",
                    ir.loc_of(self.module.display, node),
                    self.owner,
                    "type",
                )
            self.env[node.target.id] = value
            self._touch(node.target.id)
            self._note_binding(node.target.id, node.value, value)
            return
        self.statement_gap("annotated assignment target", ir.loc_of(self.module.display, node))

    def _return(self, node: ast.Return) -> None:
        loc = ir.loc_of(self.module.display, node)
        if self._branch_depth > 0:
            # `func.return` cannot live in a nested region, and continuing
            # after the branch would run statements the source did not run on
            # that path.  The flow is a gap from here on.
            # Emit the explicit gap op too: a gap without one would vanish
            # from the module's coverage record.
            self.gap_value(
                "return inside a conditional branch", loc, ir.UNKNOWN, "statement"
            )
            self._branch_return = True
            return
        if self._returned:
            self.statement_gap("statement after return", loc)
            return
        if node.value is None:
            if self.result_type is not None:
                self.gaps.add(
                    "return without a value for a value-returning function",
                    loc,
                    self.owner,
                    "type",
                )
            if self.contract is not None:
                void_value = Value(None, ir.VOID)
                self._emit_contract_ensures(void_value, loc, emit_guard=True)
            else:
                self._flush_exit_guard()
            if self.trust is not None:
                self._deferred_return = (None, None, loc)
            else:
                self.emitter.return_value(None, None, loc)
            self._returned = True
            return
        value = self.expr_expected(node.value, self.result_type)
        if self.result_type is None:
            self.gaps.add("return with a value from a void function", loc, self.owner, "type")
            self._flush_exit_guard()
            self.emitter.return_value(None, None, loc)
            self._returned = True
            return
        if value.type.text != self.result_type.text:
            # The module must type-check even when the source returns a value
            # the analysis cannot produce; the returned operand is then an
            # explicit gap of the annotated type, not a mis-typed return.
            value = self.gap_value(
                f"return value of type {value.type.text} where the annotation "
                f"says {self.result_type.text}",
                loc,
                self.result_type,
                "type",
                source=value,
            )
        if self._poisoned_return is not None:
            value = self._poisoned_value(value, loc)
        if self.contract is not None:
            # `result` is the value the clause talks about; binding it here is
            # what lets an exit guard and the clause share one SSA value.
            self.env["result"] = value
            self._emit_contract_ensures(value, loc, emit_guard=True)
        else:
            self._flush_exit_guard()
        if self.trust is not None:
            # The clauses and body live inside the trusted region; the function
            # terminator must stay outside it.
            self._deferred_return = (value.ssa, value.type, loc)
        else:
            self.emitter.return_value(value.ssa, value.type, loc)
        self._returned = True

    #===-------------------------------------------------------------------===#
    # Contract clauses and source guards
    #===-------------------------------------------------------------------===#

    def _emit_entry_snapshots(self) -> None:
        assert self.contract is not None
        for expression in contract_module.old_arguments(self.contract):
            key = ast.dump(expression)
            if key in self._entry_snapshots:
                continue
            value = self.expr(expression)
            loc = ir.loc_of(self.module.display, expression)
            snapshot = self.emitter.emit_ssa(
                f"vv.snapshot {value.ssa} : {value.type.text} {loc.mlir()}"
            )
            self._entry_snapshots[key] = (snapshot, value.type)

    def _emit_contract_requires(self) -> None:
        assert self.contract is not None
        for clause in self.contract.requires:
            condition = self.as_bool(self.expr_cached(clause.expression), clause.loc)
            marker = " {on_reject}" if clause.on_reject else ""
            self.emitter.emit_op(f"vv.require {condition.ssa}{marker} {clause.loc.mlir()}")

    def _emit_contract_ensures(
        self, value: Value, loc: ir.Loc, emit_guard: bool
    ) -> None:
        """Emit `vv.ensure` for each exit clause, then the exit guard.

        The guard has to be the operation immediately before `return`, while
        the clause must carry the guard's location: the analysis credits a
        clause only when the confirming guard and the clause sit at the same
        source position.
        """
        assert self.contract is not None
        del loc
        # A contract that names a rejection but whose body never rejects still
        # gets the clause: the backend then reports "no rejection path".
        self._emit_reject_ensures()
        pending = self._pending_exit_guard
        for clause in self.contract.ensures:
            if clause.on not in ("return", "exit"):
                continue
            condition = self.as_bool(self.expr_cached(clause.expression), clause.loc)
            clause_loc = clause.loc
            if pending is not None and pending[0].ssa == condition.ssa:
                clause_loc = pending[1]
            payload = f"vv.ensure {condition.ssa}"
            if value.ssa is not None and not value.is_void:
                payload += f" result {value.ssa} : {value.type.text}"
            if clause.on != "return":
                payload += f' {{on = {ir.mlir_string(clause.on)}}}'
            self.emitter.emit_op(f"{payload} {clause_loc.mlir()}")
        if emit_guard:
            self._flush_exit_guard()

    def _emit_reject_ensures(self) -> None:
        """Emit each `ensure ... on reject` clause once, at the rejection path."""
        if self.contract is None or self._reject_emitted:
            return
        self._reject_emitted = True
        for clause in self.contract.ensures:
            if clause.on != "reject":
                continue
            condition = self.as_bool(self.expr_cached(clause.expression), clause.loc)
            self.emitter.emit_op(
                f'vv.ensure {condition.ssa} {{on = "reject"}} {clause.loc.mlir()}'
            )

    def _flush_exit_guard(self) -> None:
        pending = self._pending_exit_guard
        if pending is None:
            return
        self._pending_exit_guard = None
        condition, guard_loc, failure = pending
        self._emit_guard(condition, "exit", failure, guard_loc)

    def _emit_guard(self, condition: Value, kind: str, failure: str, loc: ir.Loc) -> None:
        self.emitter.emit_op(
            f"vv.guard {condition.ssa} "
            f"{{kind = {ir.mlir_string(kind)}, failure = {ir.mlir_string(failure)}}} {loc.mlir()}"
        )

    def _touch(self, name: str) -> None:
        """Record a name assigned below an `if`, so all enclosing branches
        invalidate it after the merge."""
        for scope in self._touch_stack:
            scope.add(name)

    def _restore_env(self, before: dict[str, Value]) -> None:
        self.env.clear()
        self.env.update(before)

    def _if_statement(self, node: ast.If) -> None:
        """Lower `if`/`elif`/`else` to `scf.if` regions without results.

        Each branch keeps its own statement order and its own `vv.ensure`
        clauses, which is what makes every branch an independent claim.
        Assignments are branch-local: after the merge, a name assigned in
        either branch is dropped, so a later use is reported as a gap instead
        of silently reusing one path's value.
        """
        loc = ir.loc_of(self.module.display, node)
        condition = self.as_bool(
            self.expr(node.test), ir.loc_of(self.module.display, node.test)
        )
        before = dict(self.env)
        touched: set[str] = set()
        self._touch_stack.append(touched)
        branch_returned = False

        self.emitter.line(f"scf.if {condition.ssa} {{")
        self.emitter.reindent()
        self._branch_return = False
        self._lower_branch(node.body)
        branch_returned = self._branch_return
        self.emitter.line("scf.yield")
        self.emitter.dedent()

        if node.orelse:
            self.emitter.line("} else {")
            self.emitter.reindent()
            self._restore_env(before)
            self._branch_return = False
            self._lower_branch(node.orelse)
            branch_returned = branch_returned or self._branch_return
            self.emitter.line("scf.yield")
            self.emitter.dedent()
            self.emitter.line(f"}} {loc.mlir()}")
        else:
            self.emitter.line(f"}} {loc.mlir()}")

        self._touch_stack.pop()
        self._restore_env(before)
        for name in touched:
            self.env.pop(name, None)
        self._branch_return = branch_returned
        if branch_returned:
            self._unsound_flow = True

    def _lower_branch(self, statements: list[ast.stmt]) -> None:
        self._branch_depth += 1
        for index, statement in enumerate(statements):
            if self._branch_return or self._unsound_flow:
                self.statement_gap(
                    "statement after a conditional return",
                    ir.loc_of(self.module.display, statement),
                )
                continue
            next_statement = statements[index + 1] if index + 1 < len(statements) else None
            self.statement(statement, next_statement=next_statement)
        self._branch_depth -= 1

    def _assert_statement(self, node: ast.Assert, next_statement: ast.stmt | None) -> None:
        loc = ir.loc_of(self.module.display, node)
        if self.contract is None:
            # A guard is evidence for a declared clause.  Without a contract
            # there is nothing it could establish, and reading ordinary
            # control flow as a guard would put a claim-shaped op where no
            # claim exists.
            self.statement_gap("assert statement", loc)
            return
        if self.optimize:
            # `python -O` removes the assertion.  Honouring the contract would
            # mean claiming protection the running code does not have, so the
            # path is recorded as a gap instead.
            self.gap_value(
                "assert removed by the asserts-disabled configuration",
                loc,
                ir.UNKNOWN,
                "statement",
            )
            return
        condition = self._guard_condition(node.test, loc)
        if isinstance(next_statement, ast.Return):
            self._pending_exit_guard = (condition, loc, "raise")
        else:
            self._emit_guard(condition, "entry", "raise", loc)

    def _guard_statement(self, node: ast.If, next_statement: ast.stmt | None) -> bool:
        """Lower `if <bad>: <refusal>` / logging checks as `vv.guard`.

        The test is read as the *bad* condition, which is the documented
        refusal idiom (`if cost < 0: raise`).  Returns False for every other
        `if`, which keeps normal branching a gap instead of inventing a guard.
        """
        if self.contract is None:
            return False
        if node.orelse or len(node.body) != 1:
            return False
        body = node.body[0]
        if isinstance(body, ast.Raise):
            failure = "raise"
        elif isinstance(body, ast.Return):
            failure = "reject"
        elif isinstance(body, ast.Expr) and _is_logging_call(body.value):
            # A check that only logs protects nothing; it is recorded as a log
            # guard so the analysis can say "logs and continues".
            failure = "log"
        else:
            return False
        loc = ir.loc_of(self.module.display, node)
        condition = self._guard_condition(self._negate(node.test), loc)
        if isinstance(next_statement, ast.Return) and failure in ("raise", "log"):
            self._pending_exit_guard = (condition, loc, failure)
        else:
            self._emit_guard(condition, "entry", failure, loc)
            if failure == "reject":
                self._emit_reject_ensures()
        return True

    def _guard_condition(self, node: ast.expr, loc: ir.Loc) -> Value:
        """A guard condition as conjunctions/disjunctions of pure atoms.

        The analysis flattens `arith.andi` chains and compares atoms by SSA
        identity, so a guard written as `P and Q` can confirm clauses `P` and
        `Q` separately.
        """
        if isinstance(node, ast.BoolOp):
            atoms = [self._guard_condition(value, loc) for value in node.values]
            operation = "arith.andi" if isinstance(node.op, ast.And) else "arith.ori"
            result = atoms[0]
            for atom in atoms[1:]:
                ssa = self.emitter.emit_ssa(
                    f"{operation} {result.ssa}, {atom.ssa} : i1 {loc.mlir()}"
                )
                result = Value(ssa, ir.BOOL)
            return result
        return self.as_bool(self.expr_cached(node), loc)

    def _negate(self, node: ast.expr) -> ast.expr:
        """Structural negation: `not (a < 0)` becomes the atom `a >= 0`.

        Clauses are compared by identity, so the guard has to name the same
        condition the contract does; normalising the negation keeps
        `if x < 0: raise` matching `require x >= 0` without a solver.
        """
        if isinstance(node, ast.UnaryOp) and isinstance(node.op, ast.Not):
            return node.operand
        if isinstance(node, ast.BoolOp):
            inverted = ast.Or() if isinstance(node.op, ast.And) else ast.And()
            return ast.copy_location(
                ast.BoolOp(op=inverted, values=[self._negate(value) for value in node.values]),
                node,
            )
        if isinstance(node, ast.Compare) and len(node.ops) == 1:
            flipped = {
                ast.Lt: ast.GtE,
                ast.LtE: ast.Gt,
                ast.Gt: ast.LtE,
                ast.GtE: ast.Lt,
                ast.Eq: ast.NotEq,
                ast.NotEq: ast.Eq,
                ast.Is: ast.IsNot,
                ast.IsNot: ast.Is,
            }.get(type(node.ops[0]))
            if flipped is not None:
                return ast.copy_location(
                    ast.Compare(
                        left=node.left,
                        ops=[flipped()],
                        comparators=list(node.comparators),
                    ),
                    node,
                )
        return ast.copy_location(ast.UnaryOp(op=ast.Not(), operand=node), node)

    def expr_cached(self, node: ast.expr) -> Value:
        """Lower an expression, reusing a previous identical lowering.

        Only pure expressions are memoised.  The key is the AST with names
        replaced by their current SSA value, so a rebinding produces a new key
        instead of a stale hit.
        """
        key = self._cache_key(node)
        if key is None:
            return self.expr(node)
        cached = self._expression_cache.get(key)
        if cached is not None:
            return cached
        value = self.expr(node)
        self._expression_cache[key] = value
        return value

    def _cache_key(self, node: ast.expr) -> str | None:
        if not _pure_expression(node):
            return None
        environment = self.env

        class Substitute(ast.NodeTransformer):
            def visit_Name(self, inner: ast.Name) -> ast.expr:
                binding = environment.get(inner.id)
                if binding is None or binding.ssa is None:
                    return inner
                return ast.copy_location(ast.Name(id=binding.ssa, ctx=ast.Load()), inner)

        return ast.dump(Substitute().visit(copy.deepcopy(node)))

    #===-------------------------------------------------------------------===#
    # Gaps
    #===-------------------------------------------------------------------===#

    def gap_value(
        self,
        what: str,
        loc: ir.Loc,
        type_: ir.VVType = ir.UNKNOWN,
        kind: str = "construct",
        source: Value | None = None,
    ) -> Value:
        payload = f"vv.unsupported {{what = {ir.mlir_string(what)}}} : {type_.text}"
        if source is not None and source.ssa is not None:
            payload += f" from {source.ssa} : {source.type.text}"
        ssa = self.emitter.emit_ssa(f"{payload} {loc.mlir()}")
        self.gaps.add(what, loc, self.owner, kind)
        return Value(ssa, type_)

    def statement_gap(self, what: str, loc: ir.Loc) -> None:
        self.gap_value(f"{what}", loc, ir.UNKNOWN, "statement")

    #===-------------------------------------------------------------------===#
    # Expressions
    #===-------------------------------------------------------------------===#

    def expr(self, node: ast.expr) -> Value:
        loc = ir.loc_of(self.module.display, node)
        if isinstance(node, ast.Constant):
            return self._constant(node, loc)
        if isinstance(node, ast.Name):
            return self._name(node, loc)
        if isinstance(node, ast.Attribute):
            return self._attribute(node, loc)
        if isinstance(node, ast.Subscript):
            return self._subscript(node, loc)
        if isinstance(node, ast.BinOp):
            return self._binop(node, loc)
        if isinstance(node, ast.Compare):
            return self._compare(node, loc)
        if isinstance(node, ast.BoolOp):
            return self._boolop(node, loc)
        if isinstance(node, ast.UnaryOp):
            return self._unaryop(node, loc)
        if isinstance(node, ast.Call):
            return self._call(node, loc)
        if isinstance(node, ast.List):
            return self._list_literal(node, loc, None)
        if isinstance(node, ast.IfExp):
            return self._ifexp(node, loc)
        return self.gap_value(_describe(node), loc, ir.UNKNOWN)

    # -- leaves ---------------------------------------------------------- #

    def _constant(self, node: ast.Constant, loc: ir.Loc) -> Value:
        value = node.value
        if isinstance(value, bool):
            return Value(self.emitter.bool_const(value, loc), ir.BOOL)
        if isinstance(value, int):
            return Value(self.emitter.int_const(value, loc), ir.INT)
        if isinstance(value, str):
            return Value(self.emitter.string_const(value, loc), ir.STRING)
        if isinstance(value, bytes):
            return self.gap_value("bytes literal", loc, ir.BYTES)
        if value is None:
            return self.gap_value("None literal", loc, ir.UNKNOWN)
        return self.gap_value(f"{type(value).__name__} literal", loc, ir.UNKNOWN)

    def _name(self, node: ast.Name, loc: ir.Loc) -> Value:
        if node.id in self.env:
            return self.env[node.id]
        symbol = self.project.resolve(self.module, node.id)
        if isinstance(symbol, symbols.Function):
            # A bare function reference is not a value in the value-semantics
            # slice; passing it around would require a closure model.
            return self.gap_value(f"function reference {node.id!r}", loc, ir.UNKNOWN)
        if isinstance(symbol, symbols.Record):
            return self.gap_value(f"record type reference {node.id!r}", loc, ir.UNKNOWN)
        if isinstance(symbol, symbols.ModuleRef):
            return self.gap_value(f"module reference {node.id!r}", loc, ir.UNKNOWN)
        return self.gap_value(f"unbound name {node.id!r}", loc, ir.UNKNOWN)

    # -- attributes and indexing ---------------------------------------- #

    def _attribute(self, node: ast.Attribute, loc: ir.Loc) -> Value:
        # ``v.something`` in expression position is a DSL use we do not model.
        if isinstance(node.value, ast.Name) and node.value.id in self.dsl.modules:
            return self.gap_value(f"v.{node.attr} in expression position", loc, ir.UNKNOWN)
        base = self.expr(node.value)
        if base.type.kind == "record":
            return self._field_access(base, node.attr, loc)
        return self.gap_value(
            f"attribute access {node.attr!r} on {base.type.text}", loc, ir.UNKNOWN, source=base
        )

    def _field_access(self, base: Value, name: str, loc: ir.Loc) -> Value:
        field_type = base.type.field_type(name)
        if field_type is None:
            return self.gap_value(
                f"record {base.type.text} has no field {name!r}", loc, ir.UNKNOWN
            )
        ssa = self.emitter.emit_ssa(
            f"vv.field {base.ssa} {{field = {ir.mlir_string(name)}}} : "
            f"{base.type.text} -> {field_type.text} {loc.mlir()}"
        )
        return Value(ssa, field_type)

    def _subscript(self, node: ast.Subscript, loc: ir.Loc) -> Value:
        container = self.expr(node.value)
        if isinstance(node.slice, ast.Slice):
            return self.gap_value("slice", loc, ir.UNKNOWN, source=container)
        if container.type.kind == "record":
            # TypedDicts are read with `row["id"]`; the dialect models both
            # spellings as `vv.field`.  Checked before evaluating the slice so
            # the literal is not also emitted as an unused constant.
            if (
                container.type.style == "typeddict"
                and isinstance(node.slice, ast.Constant)
                and isinstance(node.slice.value, str)
            ):
                return self._field_access(container, node.slice.value, loc)
            return self.gap_value(
                f"subscript of {container.type.text}", loc, ir.UNKNOWN, source=container
            )
        index = self.expr(node.slice)
        if container.type.kind == "seq":
            element = container.type.element_type or ir.UNKNOWN
            if index.type.kind != "int":
                return self.gap_value(
                    f"sequence index of type {index.type.text}", loc, element, source=index
                )
            ssa = self.emitter.emit_ssa(
                f"vv.index {container.ssa}, {index.ssa} : {container.type.text}, "
                f"{index.type.text} -> {element.text} {loc.mlir()}"
            )
            return Value(ssa, element)
        if container.type.kind == "map":
            key_type = container.type.key_type or ir.UNKNOWN
            value_type = container.type.value_type or ir.UNKNOWN
            if index.type.text != key_type.text:
                return self.gap_value(
                    f"map key of type {index.type.text} for {container.type.text}",
                    loc,
                    value_type,
                    source=index,
                )
            ssa = self.emitter.emit_ssa(
                f"vv.index {container.ssa}, {index.ssa} : {container.type.text}, "
                f"{index.type.text} -> {value_type.text} {loc.mlir()}"
            )
            return Value(ssa, value_type)
        return self.gap_value(f"indexing {container.type.text}", loc, ir.UNKNOWN, source=container)

    # -- arithmetic and comparisons ------------------------------------- #

    INT_BINARY_OPS: dict[type[ast.operator], str] = {
        ast.Add: "add",
        ast.Sub: "sub",
        ast.Mult: "mul",
        ast.FloorDiv: "div",
        ast.Mod: "rem",
    }

    def _binop(self, node: ast.BinOp, loc: ir.Loc) -> Value:
        left = self.expr(node.left)
        right = self.expr(node.right)
        mnemonic = self.INT_BINARY_OPS.get(type(node.op))
        if mnemonic is None:
            return self.gap_value(f"{type(node.op).__name__} operator", loc, ir.UNKNOWN, source=left)
        if left.type.kind != "int" or right.type.kind != "int":
            return self.gap_value(
                f"{mnemonic} on {left.type.text} and {right.type.text}", loc, ir.UNKNOWN, source=left
            )
        ssa = self.emitter.emit_ssa(
            f"vv.{mnemonic} {left.ssa}, {right.ssa} : !vv.int {loc.mlir()}"
        )
        return Value(ssa, ir.INT)

    def _compare(self, node: ast.Compare, loc: ir.Loc) -> Value:
        if not node.ops:
            return self.gap_value("empty comparison", loc, ir.BOOL)
        # `a < b < c` evaluates a, b, then compares; c is evaluated only when
        # the first comparison held.  Emitting the later comparison inside an
        # scf.if region keeps both the order and the short circuit.
        left = self.expr(node.left)
        right_node = node.comparators[0]
        right = self.expr(right_node)
        accumulator = self._compare_pair(
            node.ops[0], left, right, ir.loc_of(self.module.display, right_node)
        )
        previous = right
        for operator, comparator in zip(node.ops[1:], node.comparators[1:]):
            previous_value = previous

            def body(
                operator: ast.cmpop = operator,
                comparator: ast.expr = comparator,
                previous_value: Value = previous_value,
            ) -> Value:
                value = self.expr(comparator)
                return self._compare_pair(
                    operator, previous_value, value, ir.loc_of(self.module.display, comparator)
                )

            accumulator = self._and_scaffold(accumulator, body, loc)
            previous = previous_value
        return accumulator

    def _compare_pair(self, operator: ast.cmpop, left: Value, right: Value, loc: ir.Loc) -> Value:
        if left.type.kind == "bool" and right.type.kind == "bool" and isinstance(
            operator, (ast.Lt, ast.LtE, ast.Gt, ast.GtE)
        ):
            return self._bool_order(operator, left, right, loc)
        if left.type.is_unknown or right.type.is_unknown:
            return self.gap_value(
                f"comparison over {left.type.text} and {right.type.text}", loc, ir.BOOL, source=left
            )
        if left.type.text != right.type.text:
            return self.gap_value(
                f"comparison between {left.type.text} and {right.type.text}", loc, ir.BOOL, source=left
            )
        predicate = ir.predicate_for(operator, left.type)
        if predicate is None:
            return self.gap_value(
                f"{type(operator).__name__} on {left.type.text}", loc, ir.BOOL, source=left
            )
        ssa = self.emitter.emit_ssa(
            f"vv.cmp {left.ssa}, {right.ssa} {{predicate = {ir.mlir_string(predicate)}}} : "
            f"{left.type.text}, {right.type.text} {loc.mlir()}"
        )
        return Value(ssa, ir.BOOL)

    # -- boolean structure ----------------------------------------------- #

    def _boolop(self, node: ast.BoolOp, loc: ir.Loc) -> Value:
        is_and = isinstance(node.op, ast.And)
        return self._bool_chain(node.values, 0, is_and, loc)

    def _bool_chain(self, values: list[ast.expr], index: int, is_and: bool, loc: ir.Loc) -> Value:
        """Short-circuit `and`/`or`, left to right.

        `a and b` is `a ? b : false` and `a or b` is `a ? true : b`; a chain
        recurses into the branch that is actually evaluated, so `a or b or c`
        becomes `a ? true : (b ? true : c)`.  Getting the sides the wrong way
        round would silently compute `¬a ∨ b`.
        """
        condition = self.as_bool(self.expr(values[index]), ir.loc_of(self.module.display, values[index]))
        if index + 1 == len(values):
            return condition
        result = self.emitter.fresh()
        self.emitter.line(f"{result} = scf.if {condition.ssa} -> (i1) {{")
        self.emitter.reindent()
        if is_and:
            inner = self._bool_chain(values, index + 1, is_and, loc)
            self.emitter.line(f"scf.yield {inner.ssa} : i1 {loc.mlir()}")
        else:
            self.emitter.line(
                f"scf.yield {self.emitter.bool_const(True, loc)} : i1 {loc.mlir()}"
            )
        self.emitter.dedent()
        self.emitter.line("} else {")
        self.emitter.reindent()
        if is_and:
            self.emitter.line(
                f"scf.yield {self.emitter.bool_const(False, loc)} : i1 {loc.mlir()}"
            )
        else:
            inner = self._bool_chain(values, index + 1, is_and, loc)
            self.emitter.line(f"scf.yield {inner.ssa} : i1 {loc.mlir()}")
        self.emitter.dedent()
        self.emitter.line(f"}} {loc.mlir()}")
        return Value(result, ir.BOOL)

    def _and_scaffold(self, condition: Value, body: Callable[[], Value], loc: ir.Loc) -> Value:
        return Value(
            self._if_value(
                condition.ssa,
                ir.BOOL,
                loc,
                lambda: self.as_bool(body(), loc),
                lambda: Value(self.emitter.bool_const(False, loc), ir.BOOL),
            ),
            ir.BOOL,
        )

    def _bool_order(self, operator: ast.cmpop, left: Value, right: Value, loc: ir.Loc) -> Value:
        """Python's ordering on booleans (`False < True`) as a conditional.

        TLA+ has no order on booleans, so `a <= b` is lowered to the equivalent
        `IF a THEN b ELSE TRUE` rather than to a comparison the checker would
        reject.
        """
        if isinstance(operator, (ast.Lt, ast.LtE)):
            then_value = right
            else_value = Value(
                self.emitter.bool_const(not isinstance(operator, ast.Lt), loc), ir.BOOL
            )
        else:
            then_value = (
                self.not_bool(right, loc)
                if isinstance(operator, ast.Gt)
                else Value(self.emitter.bool_const(True, loc), ir.BOOL)
            )
            else_value = Value(self.emitter.bool_const(False, loc), ir.BOOL)
        result = self._if_value(
            left.ssa, ir.BOOL, loc, lambda: then_value, lambda: else_value
        )
        return Value(result, ir.BOOL)

    def _if_value(
        self,
        condition: str,
        type_: ir.VVType,
        loc: ir.Loc,
        then_value: Callable[[], Value],
        else_value: Callable[[], Value],
    ) -> str:
        """Emit `scf.if` yielding one value; both branches get their own ops."""
        result = self.emitter.fresh()
        self.emitter.line(f"{result} = scf.if {condition} -> ({type_.text}) {{")
        self.emitter.reindent()
        then_result = then_value()
        self.emitter.line(f"scf.yield {then_result.ssa} : {type_.text} {loc.mlir()}")
        self.emitter.dedent()
        self.emitter.line("} else {")
        self.emitter.reindent()
        else_result = else_value()
        self.emitter.line(f"scf.yield {else_result.ssa} : {type_.text} {loc.mlir()}")
        self.emitter.dedent()
        self.emitter.line(f"}} {loc.mlir()}")
        return result

    def _unaryop(self, node: ast.UnaryOp, loc: ir.Loc) -> Value:
        if (
            isinstance(node.op, ast.USub)
            and isinstance(node.operand, ast.Constant)
            and isinstance(node.operand.value, int)
            and not isinstance(node.operand.value, bool)
        ):
            # `-1` is one typed constant, not `0 - 1`: a subtraction of two
            # literals loses the integer type in some backends, and the
            # constant is also what a witness needs to render.
            return Value(self.emitter.int_const(-node.operand.value, loc), ir.INT)
        operand = self.expr(node.operand)
        if isinstance(node.op, ast.Not):
            return self.not_bool(self.as_bool(operand, loc), loc)
        if isinstance(node.op, ast.USub):
            if operand.type.kind != "int":
                return self.gap_value(f"unary minus on {operand.type.text}", loc, ir.UNKNOWN, source=operand)
            zero = self.emitter.int_const(0, loc)
            ssa = self.emitter.emit_ssa(f"vv.sub {zero}, {operand.ssa} : !vv.int {loc.mlir()}")
            return Value(ssa, ir.INT)
        if isinstance(node.op, ast.UAdd):
            return operand
        return self.gap_value(f"{type(node.op).__name__} operator", loc, ir.UNKNOWN, source=operand)

    def not_bool(self, value: Value, loc: ir.Loc) -> Value:
        """Boolean negation as an equality against false.

        `arith.xori` would be shorter but is outside the model subset the TLC
        interpreter understands; comparison and `scf.if` are both modelled, so
        the shared IR keeps one backend-independent form.
        """
        false = self.emitter.bool_const(False, loc)
        ssa = self.emitter.emit_ssa(
            f'vv.cmp {value.ssa}, {false} {{predicate = "eq"}} : i1, i1 {loc.mlir()}'
        )
        return Value(ssa, ir.BOOL)

    def as_bool(self, value: Value, loc: ir.Loc) -> Value:
        if value.type.kind == "bool":
            return value
        return self.gap_value(
            f"condition of type {value.type.text} used as a boolean",
            loc,
            ir.BOOL,
            kind="type",
            source=value,
        )

    def _ifexp(self, node: ast.IfExp, loc: ir.Loc) -> Value:
        condition = self.as_bool(self.expr(node.test), ir.loc_of(self.module.display, node.test))
        type_ = self.infer_type(node.body)
        else_type = self.infer_type(node.orelse)
        if type_.is_void or else_type.is_void:
            return self.gap_value(
                "conditional expression without a value", loc, ir.UNKNOWN
            )
        if type_.text != else_type.text:
            self.gaps.add(
                f"conditional branches have types {type_.text} and {else_type.text}",
                loc,
                self.owner,
                "type",
            )
            type_ = ir.UNKNOWN
        result = self.emitter.fresh()
        self.emitter.line(f"{result} = scf.if {condition.ssa} -> ({type_.text}) {{")
        self.emitter.reindent()
        then_value = self._coerce(self.expr(node.body), type_, loc)
        self.emitter.line(f"scf.yield {then_value.ssa} : {type_.text} {loc.mlir()}")
        self.emitter.dedent()
        self.emitter.line("} else {")
        self.emitter.reindent()
        else_value = self._coerce(self.expr(node.orelse), type_, loc)
        self.emitter.line(f"scf.yield {else_value.ssa} : {type_.text} {loc.mlir()}")
        self.emitter.dedent()
        self.emitter.line(f"}} {loc.mlir()}")
        return Value(result, type_)

    def _coerce(self, value: Value, type_: ir.VVType, loc: ir.Loc) -> Value:
        if value.type.text == type_.text:
            return value
        return self.gap_value(
            f"value of type {value.type.text} where {type_.text} is expected",
            loc,
            type_,
            kind="type",
            source=value,
        )

    # -- calls ----------------------------------------------------------- #

    def _call(self, node: ast.Call, loc: ir.Loc) -> Value:
        if (
            isinstance(node.func, ast.Name)
            and node.func.id == "old"
            and len(node.args) == 1
            and not node.keywords
            and self.contract is not None
        ):
            key = ast.dump(node.args[0])
            captured = self._entry_snapshots.get(key)
            if captured is None:
                # No entry capture means there is no entry value to compare
                # against: the clause cannot be credited from a guess.
                return self.gap_value(
                    "old(...) of a value whose entry value was not captured",
                    loc,
                    ir.UNKNOWN,
                )
            snapshot, type_ = captured
            ssa = self.emitter.emit_ssa(
                f"vv.old {snapshot} : {ir.snapshot_type(type_).text} {loc.mlir()}"
            )
            return Value(ssa, type_)
        dsl_name = self._dsl_name(node.func)
        if dsl_name is not None:
            return self._dsl_call(dsl_name, node, loc)

        if isinstance(node.func, ast.Name) and node.func.id in ("len", "all", "any"):
            return self._builtin_call(node.func.id, node, loc)
        if isinstance(node.func, ast.Attribute) and node.func.attr == "values" and isinstance(node.func.value, ast.Call):
            return self.gap_value("mapping method call", loc, ir.UNKNOWN)

        symbol = self.project.resolve_call(self.module, node.func)
        if isinstance(symbol, symbols.Function):
            return self._analysed_call(symbol, node, loc)
        if isinstance(symbol, symbols.Record):
            return self._record_call(symbol, node, loc)
        if isinstance(symbol, symbols.External):
            if symbol.display == "dataclasses.replace":
                return self._replace_call(node, loc)

        return self._opaque_call(node, loc)

    def _dsl_name(self, func: ast.expr) -> str | None:
        if isinstance(func, ast.Attribute) and isinstance(func.value, ast.Name):
            if func.value.id in self.dsl.modules:
                return func.attr
        if isinstance(func, ast.Name):
            return self.dsl.function_name(func.id)
        return None

    def _dsl_call(self, name: str, node: ast.Call, loc: ir.Loc) -> Value:
        if name == "require":
            return self._require(node, loc)
        if name == "ensure":
            return self._ensure(node, loc)
        if name == "snapshot":
            return self._snapshot(node, loc)
        if name == "old":
            if len(node.args) != 1:
                return self.gap_value("v.old with an unexpected argument list", loc, ir.UNKNOWN)
            value = self.expr(node.args[0])
            if value.ssa in self._snapshots:
                # `v.snapshot` already yields the entry-time value, so
                # `v.old(snap)` is that same value; returning the snapshot
                # handle itself would put a `!vv.snapshot<T>` where a `T` is
                # expected.
                return value
            return self.gap_value("v.old on a value that is not a snapshot", loc, value.type, source=value)
        if name == "ask":
            return self.gap_value("v.ask outside a model operation", loc, ir.UNKNOWN)
        if name in DSL_MODEL:
            return self.gap_value(f"v.{name} model declaration", loc, ir.UNKNOWN)
        return self.gap_value(f"v.{name}", loc, ir.UNKNOWN)

    def _require(self, node: ast.Call, loc: ir.Loc) -> Value:
        if not node.args:
            return self.gap_value("v.require without a condition", loc, ir.UNKNOWN)
        condition = self.as_bool(self.expr(node.args[0]), ir.loc_of(self.module.display, node.args[0]))
        attributes = ""
        for keyword in node.keywords:
            if keyword.arg == "on_reject" and isinstance(keyword.value, ast.Constant):
                if keyword.value.value is True:
                    attributes = " {on_reject}"
                elif keyword.value.value is not False:
                    self.gaps.add(
                        f"v.require on_reject={keyword.value.value!r}", loc, self.owner, "construct"
                    )
            else:
                self.gaps.add(
                    f"v.require keyword {keyword.arg!r}", loc, self.owner, "construct"
                )
        self.emitter.emit_op(f"vv.require {condition.ssa}{attributes} {loc.mlir()}")
        return VALUE_VOID

    def _ensure(self, node: ast.Call, loc: ir.Loc) -> Value:
        if not node.args:
            return self.gap_value("v.ensure without a condition", loc, ir.UNKNOWN)
        condition = self.as_bool(self.expr(node.args[0]), ir.loc_of(self.module.display, node.args[0]))
        on: str | None = None
        explicit_result: ast.expr | None = None
        for keyword in node.keywords:
            if keyword.arg == "on" and isinstance(keyword.value, ast.Constant) and isinstance(keyword.value.value, str):
                on = keyword.value.value
            elif keyword.arg == "result":
                explicit_result = keyword.value
            else:
                self.gaps.add(f"v.ensure keyword {keyword.arg!r}", loc, self.owner, "construct")
        result_value: Value | None = None
        if explicit_result is not None:
            result_value = self.expr(explicit_result)
        elif "result" in self.env:
            # DESIGN §4.4 names the observed value `result`; passing it keeps
            # the postcondition tied to the value the caller receives.
            result_value = self.env["result"]
        payload = f"vv.ensure {condition.ssa}"
        if result_value is not None and result_value.ssa is not None and not result_value.is_void:
            payload += f" result {result_value.ssa} : {result_value.type.text}"
        if on is not None and on not in ("return", "reject", "exit"):
            self.gaps.add(
                f"v.ensure on={on!r} is not a known exit kind", loc, self.owner, "construct"
            )
            on = None
        if on is not None:
            payload += f" {{on = {ir.mlir_string(on)}}}"
        self.emitter.emit_op(f"{payload} {loc.mlir()}")
        return VALUE_VOID

    def _snapshot(self, node: ast.Call, loc: ir.Loc) -> Value:
        if len(node.args) != 1:
            return self.gap_value("v.snapshot with an unexpected argument list", loc, ir.UNKNOWN)
        value = self.expr(node.args[0])
        snapshot = self.emitter.emit_ssa(
            f"vv.snapshot {value.ssa} : {value.type.text} {loc.mlir()}"
        )
        # `old` turns the capture back into a value of the original type, which
        # is what the Python binding sees.
        old = self.emitter.emit_ssa(
            f"vv.old {snapshot} : {ir.snapshot_type(value.type).text} {loc.mlir()}"
        )
        self._snapshots[old] = snapshot
        return Value(old, value.type)

    def _builtin_call(self, name: str, node: ast.Call, loc: ir.Loc) -> Value:
        if name == "len":
            if len(node.args) != 1:
                return self.gap_value("len with an unexpected argument list", loc, ir.INT)
            value = self.expr(node.args[0])
            if value.type.kind in ("seq", "set", "map", "string", "bytes"):
                ssa = self.emitter.emit_ssa(f"vv.len {value.ssa} : {value.type.text} {loc.mlir()}")
                return Value(ssa, ir.INT)
            return self.gap_value(f"len of {value.type.text}", loc, ir.INT, source=value)
        if name in ("all", "any"):
            return self._quantify(name, node, loc)
        return self._opaque_call(node, loc)

    def _quantify(self, kind: str, node: ast.Call, loc: ir.Loc) -> Value:
        if len(node.args) != 1 or node.keywords or not isinstance(node.args[0], ast.GeneratorExp):
            return self.gap_value(
                f"{kind} over an argument that is not a generator over range(...) or a sequence",
                loc,
                ir.BOOL,
            )
        generator = node.args[0]
        return self._quantify_generator(generator.generators, generator.elt, 0, kind, loc)

    def _quantify_generator(
        self,
        generators: list[ast.comprehension],
        element: ast.expr,
        index: int,
        kind: str,
        loc: ir.Loc,
    ) -> Value:
        comprehension = generators[index]
        if not isinstance(comprehension.target, ast.Name):
            return self.gap_value("generator target", loc, ir.BOOL)
        if comprehension.ifs:
            return self.gap_value("generator filter clause", loc, ir.BOOL)
        iterable = self._iterable(comprehension.iter, loc)
        if iterable is None or iterable.type.kind not in ("seq", "set"):
            return self.gap_value(
                f"{kind} over {iterable.type.text if iterable else 'an unsupported iterable'}",
                loc,
                ir.BOOL,
            )
        element_type = iterable.type.element_type or ir.UNKNOWN
        if kind == "any" and iterable.type.kind == "seq":
            return self._any_generator(
                generators, element, index, comprehension, iterable, element_type, loc
            )
        result = self.emitter.fresh()
        header = (
            f"{result} = vv.quantify {iterable.ssa} {{kind = {ir.mlir_string(kind)}, "
            f"binder = {ir.mlir_string(comprehension.target.id)}}} : {iterable.type.text} -> i1 {{"
        )
        self.emitter.line(header)
        self.emitter.reindent()
        binder = self.emitter.fresh()
        self.emitter.line(f"^bb0({binder}: {element_type.text}):")
        self.emitter.reindent()
        previous = self.env.get(comprehension.target.id)
        self.env[comprehension.target.id] = Value(binder, element_type)
        if index + 1 < len(generators):
            body = self._quantify_generator(generators, element, index + 1, kind, loc)
        else:
            body = self.as_bool(self.expr(element), ir.loc_of(self.module.display, element))
        if previous is None:
            self.env.pop(comprehension.target.id, None)
        else:
            self.env[comprehension.target.id] = previous
        self.emitter.line(f"vv.yield {body.ssa} : i1 {loc.mlir()}")
        self.emitter.dedent()
        self.emitter.dedent()
        self.emitter.line(f"}} {loc.mlir()}")
        return Value(result, ir.BOOL)

    def _iterable(self, node: ast.expr, loc: ir.Loc) -> Value | None:
        """Lower the iterable of a generator: ``range(...)`` or a sequence."""
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id == "range":
            if node.keywords:
                return None
            if not 1 <= len(node.args) <= 3:
                return None
            if len(node.args) == 3:
                step = node.args[2]
                if not (isinstance(step, ast.Constant) and step.value == 1 and not isinstance(step.value, bool)):
                    self.gaps.add("range step other than 1", ir.loc_of(self.module.display, node), self.owner)
                    return None
            if len(node.args) == 1:
                lower = Value(self.emitter.int_const(0, loc), ir.INT)
                upper = self.expr(node.args[0])
            else:
                lower = self.expr(node.args[0])
                upper = self.expr(node.args[1])
            if lower.type.kind != "int" or upper.type.kind != "int":
                self.gaps.add(
                    f"range bounds of type {lower.type.text} and {upper.type.text}",
                    loc,
                    self.owner,
                    "type",
                )
                return None
            ssa = self.emitter.emit_ssa(
                f"vv.range {lower.ssa}, {upper.ssa} : !vv.int, !vv.int -> !vv.seq<!vv.int> {loc.mlir()}"
            )
            return Value(ssa, ir.seq_type(ir.INT))
        return self.expr(node)

    def _analysed_call(self, function: symbols.Function, node: ast.Call, loc: ir.Loc) -> Value:
        if function.is_async:
            return self._opaque_call(node, loc)
        parameters, result = self.project.signature(function)
        operands = self._call_operands(node, parameters, function, loc)
        if any(operand.is_void for operand in operands):
            return self.gap_value(
                f"call of {function.name} with a void argument", loc, result or ir.UNKNOWN
            )
        symbol_name = self.registry.symbol_for(function)
        if result is None:
            self.emitter.emit_op(
                f"vv.call @{symbol_name}({', '.join(value.ssa for value in operands)}) : "
                f"({', '.join(value.type.text for value in operands)}) -> () {loc.mlir()}"
            )
            return VALUE_VOID
        ssa = self.emitter.emit_ssa(
            f"vv.call @{symbol_name}({', '.join(value.ssa for value in operands)}) : "
            f"({', '.join(value.type.text for value in operands)}) -> {result.text} {loc.mlir()}"
        )
        return Value(ssa, result)

    def _call_operands(
        self,
        node: ast.Call,
        parameters: list[tuple[str, ir.VVType]],
        target: symbols.Function | None,
        loc: ir.Loc,
    ) -> list[Value]:
        """Evaluate actual arguments in source order and match them to formals."""
        evaluated: list[tuple[str | None, Value, ir.Loc]] = []
        for argument in node.args:
            evaluated.append((None, self.expr(argument), ir.loc_of(self.module.display, argument)))
        keywords: dict[str, Value] = {}
        for keyword in node.keywords:
            if keyword.arg is None:
                evaluated.append((None, self.gap_value("**kwargs unpacking", loc, ir.UNKNOWN), loc))
                continue
            keywords[keyword.arg] = self.expr(keyword.value)
            evaluated.append((keyword.arg, keywords[keyword.arg], ir.loc_of(self.module.display, keyword.value)))

        formal_names = [name for name, _ in parameters]
        positional = [value for name, value, _ in evaluated if name is None]
        if len(positional) > len(parameters):
            self.gaps.add(
                f"call passes {len(positional)} positional arguments to {len(parameters)} parameters",
                loc,
                self.owner,
            )
        ordered: list[Value] = []
        for index, (name, type_) in enumerate(parameters):
            values_for_name = [value for keyword, value, _ in evaluated if keyword == name]
            if values_for_name:
                value = values_for_name[0]
            elif index < len(positional):
                value = positional[index]
            else:
                self.gaps.add(
                    f"call omits parameter {name!r} and relies on its default", loc, self.owner
                )
                continue
            if value.type.text != type_.text and not type_.is_unknown and not value.type.is_unknown:
                self.gaps.add(
                    f"argument of type {value.type.text} for parameter {name!r} of type {type_.text}",
                    loc,
                    self.owner,
                    "type",
                )
            ordered.append(value)
        unknown_keywords = [name for name in keywords if name not in formal_names]
        for name in unknown_keywords:
            self.gaps.add(f"call passes unknown keyword {name!r}", loc, self.owner)
        del target
        return ordered

    def _record_call(self, record: symbols.Record, node: ast.Call, loc: ir.Loc) -> Value:
        record_schema = self.project.record_type(record)
        if record_schema.kind != "record":
            return self.gap_value(f"record {record.name} with an unmodelled schema", loc, ir.UNKNOWN)
        names = list(record_schema.field_names())
        values: dict[str, Value] = {}
        for index, argument in enumerate(node.args):
            if index >= len(names):
                self.gaps.add(f"too many positional fields for {record.name}", loc, self.owner)
                break
            values[names[index]] = self.expr(argument)
        for keyword in node.keywords:
            if keyword.arg is None:
                self.gaps.add(f"**kwargs in construction of {record.name}", loc, self.owner)
                continue
            if record_schema.field_type(keyword.arg) is None:
                self.gaps.add(f"{record.name} has no field {keyword.arg!r}", loc, self.owner)
                continue
            values[keyword.arg] = self.expr(keyword.value)
        return self._construct(record_schema, values, loc, record.name)

    def _construct(
        self, record_schema: ir.VVType, values: dict[str, Value], loc: ir.Loc, display: str
    ) -> Value:
        missing = [name for name in record_schema.field_names() if name not in values]
        if missing:
            self.gaps.add(
                f"{display} constructed without field(s) {', '.join(missing)}", loc, self.owner
            )
            return self.gap_value(f"incomplete construction of {display}", loc, record_schema)
        operands: list[Value] = []
        fields: list[str] = []
        for name in record_schema.field_names():
            value = values[name]
            expected = record_schema.field_type(name) or ir.UNKNOWN
            if value.type.text != expected.text:
                self.gaps.add(
                    f"field {name!r} of {display} gets {value.type.text}, expected {expected.text}",
                    loc,
                    self.owner,
                    "type",
                )
                return self.gap_value(f"ill-typed construction of {display}", loc, record_schema)
            operands.append(value)
            fields.append(name)
        rendered_fields = ", ".join(ir.mlir_string(name) for name in fields)
        ssa = self.emitter.emit_ssa(
            f"vv.construct({', '.join(value.ssa for value in operands)}) "
            f"{{fields = [{rendered_fields}]}} : "
            f"({', '.join(value.type.text for value in operands)}) -> {record_schema.text} {loc.mlir()}"
        )
        return Value(ssa, record_schema)

    def _replace_call(self, node: ast.Call, loc: ir.Loc) -> Value:
        """``dataclasses.replace(value, **changes)`` as a record rebuild."""
        if not node.args:
            return self.gap_value("dataclasses.replace without a value", loc, ir.UNKNOWN)
        base = self.expr(node.args[0])
        if base.type.kind != "record":
            return self._opaque_call(node, loc)
        changes: dict[str, Value] = {}
        for keyword in node.keywords:
            if keyword.arg is None:
                self.gaps.add("**changes in dataclasses.replace", loc, self.owner)
                continue
            changes[keyword.arg] = self.expr(keyword.value)
        values: dict[str, Value] = {}
        for name in base.type.field_names():
            if name in changes:
                values[name] = changes[name]
            else:
                field_type = base.type.field_type(name) or ir.UNKNOWN
                ssa = self.emitter.emit_ssa(
                    f"vv.field {base.ssa} {{field = {ir.mlir_string(name)}}} : "
                    f"{base.type.text} -> {field_type.text} {loc.mlir()}"
                )
                values[name] = Value(ssa, field_type)
        return self._construct(base.type, values, loc, "dataclasses.replace")

    def _opaque_call(self, node: ast.Call, loc: ir.Loc) -> Value:
        operands = [self.expr(argument) for argument in node.args]
        symbol = self._opaque_symbol(node.func)
        if any(operand.is_void for operand in operands):
            return self.gap_value(f"call of {symbol} with a void argument", loc, ir.UNKNOWN)
        ssa = self.emitter.emit_ssa(
            f"vv.opaque_call {ir.mlir_string(symbol)}({', '.join(value.ssa for value in operands)}) : "
            f"({', '.join(value.type.text for value in operands)}) -> !vv.unknown {loc.mlir()}"
        )
        # An opaque call's effects are unknown by construction; the op carries
        # that fact, so the claim reports `unknown` instead of trusting it.
        return Value(ssa, ir.UNKNOWN)

    def _opaque_symbol(self, func: ast.expr) -> str:
        if isinstance(func, ast.Name):
            return f"builtins.{func.id}" if func.id in dir(builtins) else func.id
        if isinstance(func, ast.Attribute):
            try:
                return symbols.dotted_name(func)
            except ValueError:
                return f"method.{func.attr}"
        return "call"

    # -- type inference (for region headers) ---------------------------- #

    def infer_type(self, node: ast.expr) -> ir.VVType:
        """Best-effort type of an expression without emitting ops.

        Only needed where the IR shape depends on a type before the branch is
        lowered (``scf.if`` result types).  A wrong or missing answer degrades
        to ``!vv.unknown`` plus a recorded gap, never to a concrete guess.
        """
        if isinstance(node, ast.Constant):
            value = node.value
            if isinstance(value, bool):
                return ir.BOOL
            if isinstance(value, int):
                return ir.INT
            if isinstance(value, str):
                return ir.STRING
            if isinstance(value, bytes):
                return ir.BYTES
            return ir.UNKNOWN
        if isinstance(node, ast.Name):
            return self.env[node.id].type if node.id in self.env else ir.UNKNOWN
        if isinstance(node, ast.BinOp):
            if type(node.op) in self.INT_BINARY_OPS:
                left = self.infer_type(node.left)
                right = self.infer_type(node.right)
                return ir.INT if left.kind == "int" and right.kind == "int" else ir.UNKNOWN
            return ir.UNKNOWN
        if isinstance(node, ast.UnaryOp):
            return ir.BOOL if isinstance(node.op, ast.Not) else ir.INT
        if isinstance(node, (ast.Compare, ast.BoolOp)):
            return ir.BOOL
        if isinstance(node, ast.Attribute):
            base = self.infer_type(node.value)
            if base.kind == "record":
                return base.field_type(node.attr) or ir.UNKNOWN
            return ir.UNKNOWN
        if isinstance(node, ast.Subscript):
            container = self.infer_type(node.value)
            if container.kind == "seq":
                return container.element_type or ir.UNKNOWN
            if container.kind == "map":
                return container.value_type or ir.UNKNOWN
            if (
                container.kind == "record"
                and container.style == "typeddict"
                and isinstance(node.slice, ast.Constant)
                and isinstance(node.slice.value, str)
            ):
                return container.field_type(node.slice.value) or ir.UNKNOWN
            return ir.UNKNOWN
        if isinstance(node, ast.IfExp):
            body = self.infer_type(node.body)
            other = self.infer_type(node.orelse)
            return body if body.text == other.text else ir.UNKNOWN
        if isinstance(node, ast.Call):
            dsl_name = self._dsl_name(node.func)
            if dsl_name == "snapshot":
                return self.infer_type(node.args[0]) if node.args else ir.UNKNOWN
            if dsl_name in DSL_EXPRESSIONS or dsl_name in DSL_MODEL:
                return ir.UNKNOWN if dsl_name not in ("require", "ensure") else ir.VOID
            if isinstance(node.func, ast.Name) and node.func.id in ("len",):
                return ir.INT
            if isinstance(node.func, ast.Name) and node.func.id in ("all", "any"):
                return ir.BOOL
            symbol = self.project.resolve_call(self.module, node.func)
            if isinstance(symbol, symbols.Function):
                _, result = self.project.signature(symbol)
                return result or ir.VOID
            if isinstance(symbol, symbols.Record):
                return self.project.record_type(symbol)
            return ir.UNKNOWN
        return ir.UNKNOWN


def _tail_return_value(statements: list[ast.stmt]) -> ast.expr | None:
    """The value of a statement list in which every path returns.

    A sequence of `if <c>: return a` checks followed by a final `return b` is
    one nested conditional: `return a if c else (… if … else b)`.  The merge is
    only allowed when there is nothing else in the list, so a branch with an
    effect or a statement before the checks is left alone and stays the
    explicit gap it is today.
    """
    statements = searches.inline_local_writes(statements)
    if not statements:
        return None
    first, rest = statements[0], statements[1:]
    if isinstance(first, ast.Return):
        if rest or first.value is None:
            return None
        return first.value
    if isinstance(first, ast.If):
        then_value = _tail_return_value(first.body)
        if then_value is None:
            return None
        if first.orelse:
            if rest:
                # Both arms return, so the statements after are unreachable;
                # leave that shape to the gap instead of guessing.
                return None
            else_value = _tail_return_value(first.orelse)
        else:
            else_value = _tail_return_value(rest)
        if else_value is None:
            return None
        return ast.copy_location(
            ast.IfExp(test=first.test, body=then_value, orelse=else_value), first
        )
    return None


def _merge_tail_returns(body: list[ast.stmt]) -> list[ast.stmt]:
    """Collapse a fully-returning body into one `return <conditional>`.

    A `func.return` cannot live inside an `scf.if` region, so a branch that
    returns would otherwise be an unmodelled path.  When every path of the body
    ends in a bare `return`, the body is one returning expression; the rewrite
    preserves the order in which the conditions are evaluated.
    """
    merged = _tail_return_value(searches.rewrite_search_loops(body))
    if merged is None:
        return list(body)
    return [ast.copy_location(ast.Return(value=merged), body[-1])]


def _pure_expression(node: ast.expr) -> bool:
    """True for expressions the memo table may share without changing effects."""
    for inner in ast.walk(node):
        if isinstance(
            inner,
            (
                ast.Call,
                ast.Lambda,
                ast.Await,
                ast.Yield,
                ast.YieldFrom,
                ast.NamedExpr,
                ast.ListComp,
                ast.SetComp,
                ast.DictComp,
                ast.GeneratorExp,
            ),
        ):
            return False
    return True


def _is_logging_call(node: ast.expr) -> bool:
    if not isinstance(node, ast.Call):
        return False
    if isinstance(node.func, ast.Attribute):
        if node.func.attr in ("warning", "warn", "error", "info", "debug", "exception", "critical"):
            return True
        return False
    if isinstance(node.func, ast.Name):
        return node.func.id in ("log", "warn", "print")
    return False


def _describe(node: ast.AST) -> str:
    """Human description of an AST node for the ``what`` attribute of a gap."""
    names = {
        ast.ListComp: "list comprehension",
        ast.SetComp: "set comprehension",
        ast.DictComp: "dict comprehension",
        ast.GeneratorExp: "generator expression",
        ast.Lambda: "lambda",
        ast.List: "list literal",
        ast.Tuple: "tuple literal",
        ast.Dict: "dict literal",
        ast.Set: "set literal",
        ast.JoinedStr: "f-string",
        ast.Await: "await expression",
        ast.Yield: "yield expression",
        ast.YieldFrom: "yield from expression",
        ast.NamedExpr: "assignment expression",
        ast.Starred: "starred expression",
    }
    for node_type, description in names.items():
        if isinstance(node, node_type):
            return description
    return type(node).__name__

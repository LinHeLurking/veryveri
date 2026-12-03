"""Lower `with v.model(...)` blocks to the shared finite-state model IR.

A model is not a function contract: it declares one state schema, the initial
state, the atomic operations a scheduler may pick, and the invariants or
temporal goals checked over reachable states (DESIGN §7.2).  The dialect splits
that into `vv.model` + `vv.init` + `vv.operation` + `vv.invariant` /
`vv.temporal`, and the model backend reads the operation bodies from ordinary
`func.func`s in the same module.

Two lowering jobs are specific to operations:

* **state threading.**  Python operation bodies mutate fields of one state
  object (`s.done = True`) and return `None`.  The IR step is a function from
  one state record to the successor record, so mutations are collected as field
  overrides and materialised into a `vv.construct` at every merge point; a
  branch becomes an `scf.if` that yields the successor state of each path.
* **enabledness.**  A step is only scheduled when its guard holds.  The guard
  is either the `enabled=` predicate passed to `v.operation`, an explicit
  `v.ask(...)`/`v.require(...)` in the body, or the common up-front
  `if not <cond>: return` idiom.  All of them become leading `vv.require`s so
  the backend sees one enabled condition instead of a path condition.

Everything outside that slice becomes a located gap: the model lowers as far as
it can and the module still verifies with `veryveri-opt`, but no claim is made
about the part that was dropped (DESIGN §5.2, §8.2).
"""

from __future__ import annotations

import ast
from dataclasses import dataclass, field

from . import ir, lower, symbols
from .emitter import BodyEmitter, FunctionEmitter


#===-----------------------------------------------------------------------===#
# Result
#===-----------------------------------------------------------------------===#


@dataclass
class ModelGoal:
    """One checkable goal of a model, with the claim id the core will use.

    The id mirrors `tools/veryveri-verify`: one claim per invariant (numbered in
    body order) and one per temporal goal.  The pytest plugin maps claims to
    items by this id, so it has to be produced where the declaration order is
    known instead of being guessed from the report.
    """

    kind: str  # "invariant" | "temporal"
    name: str
    claim_id: str
    loc: ir.Loc
    temporal_kind: str = ""

    def as_json(self) -> dict[str, object]:
        payload: dict[str, object] = {
            "kind": self.kind,
            "name": self.name,
            "claim_id": self.claim_id,
        }
        if self.temporal_kind:
            payload["temporal_kind"] = self.temporal_kind
        payload.update(self.loc.as_json())
        return payload


@dataclass
class ModelLowering:
    """One `vv.model` block plus the operation functions it needs."""

    text: str
    functions: list[str] = field(default_factory=list)
    function_infos: list[tuple[str, str, ir.Loc]] = field(default_factory=list)
    name: str = ""
    loc: ir.Loc | None = None
    operations: list[str] = field(default_factory=list)
    goals: list[ModelGoal] = field(default_factory=list)


@dataclass
class _OperationDecl:
    name: str
    function: symbols.Function
    enabled: ast.expr | None
    loc: ir.Loc
    symbol: str = ""


@dataclass
class _InvariantDecl:
    name: str
    predicate: ast.expr
    on: str | None
    loc: ir.Loc


@dataclass
class _TemporalDecl:
    name: str
    kind: str
    predicates: list[ast.expr]
    loc: ir.Loc


@dataclass
class _StateSnapshot:
    ssa: str
    overrides: dict[str, lower.Value]
    stopped: bool
    unsound: bool


#===-----------------------------------------------------------------------===#
# Entry point
#===-----------------------------------------------------------------------===#


def is_model_block(node: ast.stmt, dsl) -> bool:
    """True when `node` is a `with v.model(...)` declaration."""
    if not isinstance(node, ast.With) or len(node.items) != 1:
        return False
    context = node.items[0].context_expr
    if not isinstance(context, ast.Call):
        return False
    try:
        dotted = symbols.dotted_name(context.func)
    except ValueError:
        return False
    return dsl.matches(dotted, "model")


def lower_model(
    project: symbols.Project,
    verify_module: symbols.SourceModule,
    dsl,
    registry,
    gaps: ir.GapLog,
    block: ast.With,
    index: int,
) -> ModelLowering | None:
    """Lower one `with v.model(...)` block.

    Returns ``None`` when even the state schema cannot be derived; the caller
    then reports the block as a model-level gap and the module stays valid.
    """
    context = block.items[0].context_expr
    assert isinstance(context, ast.Call)
    loc = ir.loc_of(verify_module.display, block)
    owner = registry.claim_module_symbol(_model_owner(verify_module, index))

    initial = _keyword(context, "initial")
    if initial is None:
        gaps.add("v.model without an initial state", loc, owner, "model")
        return None
    state, state_loc = _state_type(project, verify_module, initial, gaps, owner)
    if state is None:
        gaps.add(
            "the model initial state is not a dataclass construction, so the "
            "state schema cannot be derived",
            ir.loc_of(verify_module.display, initial),
            owner,
            "model",
        )
        return None

    operations: list[_OperationDecl] = []
    invariants: list[_InvariantDecl] = []
    temporals: list[_TemporalDecl] = []
    handles: dict[str, _OperationDecl] = {}
    failures = 0

    for statement in block.body:
        target = statement
        handle: str | None = None
        if isinstance(statement, ast.Assign) and len(statement.targets) == 1 and isinstance(
            statement.targets[0], ast.Name
        ):
            handle = statement.targets[0].id
            target = statement.value
        call_expr = target.value if isinstance(target, ast.Expr) else target
        if not isinstance(call_expr, ast.Call):
            failures += 1
            gaps.add(
                f"statement inside v.model: {type(statement).__name__.lower()}",
                ir.loc_of(verify_module.display, statement),
                owner,
                "model",
            )
            continue
        call = call_expr
        method = _model_method(call, dsl)
        statement_loc = ir.loc_of(verify_module.display, statement)
        if method == "operation":
            declaration = _operation_decl(project, verify_module, call, statement_loc, gaps, owner)
            if declaration is not None:
                operations.append(declaration)
                if handle:
                    handles[handle] = declaration
            else:
                failures += 1
        elif method == "weak_fair":
            # Fairness is fixed weak fairness for every model; there is no IR
            # attribute to set, only a reference to validate.
            if not call.args or not isinstance(call.args[0], ast.Name) or call.args[0].id not in handles:
                failures += 1
                gaps.add(
                    "v.weak_fair must name a previously declared operation handle",
                    statement_loc,
                    owner,
                    "model",
                )
        elif method == "invariant":
            declaration = _invariant_decl(call, statement_loc, len(invariants), gaps, owner)
            if declaration is not None:
                invariants.append(declaration)
            else:
                failures += 1
        elif method in ("leads_to", "always", "eventually", "temporal"):
            declarations = _temporal_decls(call, method, statement_loc, len(temporals), gaps, owner)
            if declarations:
                temporals.extend(declarations)
            else:
                failures += 1
        elif method == "env_action":
            failures += 1
            gaps.add(
                "v.env_action has no lowered form yet; environment steps are not "
                "part of this model",
                statement_loc,
                owner,
                "model",
            )
        else:
            failures += 1
            gaps.add(
                f"unsupported model statement: {method or type(statement).__name__}",
                statement_loc,
                owner,
                "model",
            )

    if not operations:
        gaps.add("the model declares no operation", loc, owner, "model")
    del failures

    # Operation functions first: they record pre-emitted symbols before any
    # property call could try to lower the same function value-semantically.
    function_texts: list[str] = []
    function_infos: list[tuple[str, str, ir.Loc]] = []
    for declaration in operations:
        symbol_name = registry.claim_symbol(declaration.function)
        declaration.symbol = symbol_name
        registry.mark_state_function(declaration.function, symbol_name)
        text = _lower_operation(
            project, declaration, state, registry, gaps, dsl, owner
        )
        function_texts.append(text)
        function_infos.append((symbol_name, declaration.function.display_name, declaration.function.loc))

    model = BodyEmitter(depth=1)
    model.absorb(_lower_init(project, verify_module, initial, state, registry, gaps, dsl, owner))
    for declaration in operations:
        model.line(
            f"vv.operation @{declaration.symbol} = @{declaration.symbol} {declaration.loc.mlir()}"
        )
    for declaration in invariants:
        model.absorb(
            _lower_invariant(project, verify_module, declaration, state, registry, gaps, dsl, owner)
        )
    for declaration in temporals:
        model.absorb(
            _lower_temporal(project, verify_module, declaration, state, registry, gaps, dsl, owner)
        )
    text = f"vv.model @{owner} : {state.text} {{\n{model.text()}\n}} {loc.mlir()}"
    goals: list[ModelGoal] = []
    for position, declaration in enumerate(invariants, start=1):
        goals.append(
            ModelGoal(
                kind="invariant",
                name=declaration.name,
                claim_id=f"{owner}#invariant{position}-{declaration.name}",
                loc=declaration.loc,
            )
        )
    for declaration in temporals:
        goals.append(
            ModelGoal(
                kind="temporal",
                name=declaration.name,
                claim_id=f"{owner}#temporal-{declaration.name}-{declaration.kind}",
                loc=declaration.loc,
                temporal_kind=declaration.kind,
            )
        )
    return ModelLowering(
        text=text,
        functions=function_texts,
        function_infos=function_infos,
        name=owner,
        loc=loc,
        operations=[declaration.symbol for declaration in operations],
        goals=goals,
    )


#===-----------------------------------------------------------------------===#
# Declaration parsing
#===-----------------------------------------------------------------------===#


def _model_owner(verify_module: symbols.SourceModule, index: int) -> str:
    stem = verify_module.path.name
    if stem.endswith(".verify.py"):
        stem = stem[: -len(".verify.py")]
    else:
        stem = verify_module.path.stem
    base = "".join(char if char.isalnum() or char == "_" else "_" for char in stem) or "model"
    return base if index == 0 else f"{base}_{index + 1}"


def _keyword(call: ast.Call, name: str) -> ast.expr | None:
    for keyword in call.keywords:
        if keyword.arg == name:
            return keyword.value
    return None


def _literal_bool(node: ast.expr | None) -> bool | None:
    if isinstance(node, ast.Constant) and isinstance(node.value, bool):
        return node.value
    return None


def _literal_str(node: ast.expr | None) -> str | None:
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return node.value
    return None


def _model_method(call: ast.Call, dsl) -> str | None:
    if not isinstance(call.func, (ast.Name, ast.Attribute)):
        return None
    try:
        dotted = symbols.dotted_name(call.func)
    except ValueError:
        return None
    for method in ("operation", "weak_fair", "invariant", "leads_to", "always",
                   "eventually", "temporal", "env_action"):
        if dsl.matches(dotted, method):
            return method
    return None


def _state_type(
    project: symbols.Project,
    module: symbols.SourceModule,
    initial: ast.expr,
    gaps: ir.GapLog,
    owner: str,
) -> tuple[ir.VVType | None, ir.Loc]:
    """State schema derived from the dataclass named by the initial value."""
    loc = ir.loc_of(module.display, initial)
    if not isinstance(initial, ast.Call):
        return None, loc
    symbol = project.resolve_call(module, initial.func)
    if not isinstance(symbol, symbols.Record):
        return None, loc
    state = project.record_type(symbol)
    if state.kind != "record":
        return None, loc
    for name, field_type in state.fields:
        if field_type.is_unknown:
            gaps.add(
                f"state field {name!r} has no shared-IR type; the model cannot type it",
                ir.loc_of(module.display, symbol.node),
                owner,
                "type",
            )
    return state, loc


def _operation_decl(
    project: symbols.Project,
    module: symbols.SourceModule,
    call: ast.Call,
    loc: ir.Loc,
    gaps: ir.GapLog,
    owner: str,
) -> _OperationDecl | None:
    if len(call.args) != 1 or not isinstance(call.args[0], (ast.Name, ast.Attribute)):
        gaps.add("v.operation expects one source function", loc, owner, "model")
        return None
    symbol = project.resolve_call(module, call.args[0])
    if not isinstance(symbol, symbols.Function):
        gaps.add(
            "v.operation names a function that is not in the analysed sources",
            loc,
            owner,
            "model",
        )
        return None
    for keyword in call.keywords:
        if keyword.arg == "atomic":
            value = _literal_bool(keyword.value)
            if value is False:
                gaps.add(
                    "v.operation(atomic=False) is outside the model premise: every "
                    "declared operation is one atomic step",
                    loc,
                    owner,
                    "model",
                )
        elif keyword.arg == "enabled":
            pass
        else:
            gaps.add(f"v.operation keyword {keyword.arg!r}", loc, owner, "model")
    enabled = _keyword(call, "enabled")
    if enabled is not None and not isinstance(enabled, ast.Lambda):
        gaps.add("v.operation(enabled=...) must be a lambda over the state", loc, owner, "model")
        enabled = None
    return _OperationDecl(name=symbol.name, function=symbol, enabled=enabled, loc=loc)


def _invariant_decl(
    call: ast.Call,
    loc: ir.Loc,
    index: int,
    gaps: ir.GapLog,
    owner: str,
) -> _InvariantDecl | None:
    if len(call.args) != 1 or not isinstance(call.args[0], ast.Lambda):
        gaps.add("v.invariant expects one lambda over the state", loc, owner, "model")
        return None
    on = _keyword(call, "on")
    on_name = _literal_str(on)
    if on is not None and on_name is None:
        gaps.add("v.invariant(on=...) must be a literal boundary", loc, owner, "model")
    name = _literal_str(_keyword(call, "name")) or ("invariant" if index == 0 else f"invariant_{index + 1}")
    return _InvariantDecl(name=name, predicate=call.args[0], on=on_name, loc=loc)


def _temporal_decls(
    call: ast.Call,
    method: str,
    loc: ir.Loc,
    index: int,
    gaps: ir.GapLog,
    owner: str,
) -> list[_TemporalDecl]:
    explicit_name = _literal_str(_keyword(call, "name"))
    kind = _literal_str(_keyword(call, "kind"))
    arguments = list(call.args)
    if method == "leads_to":
        kind = "leads_to"
        predicates = arguments
    elif method == "always":
        kind = "always"
        predicates = arguments
    elif method == "eventually":
        kind = "eventually"
        predicates = arguments
    elif method == "temporal":
        if arguments and isinstance(arguments[0], ast.Constant) and isinstance(
            arguments[0].value, str
        ):
            explicit_name = arguments[0].value
            arguments = arguments[1:]
        predicates = arguments
        if kind is None:
            kind = "leads_to" if len(predicates) == 2 else "always"
    else:  # pragma: no cover - guarded by the caller
        return []
    expected = 2 if kind == "leads_to" else 1
    if len(predicates) != expected or not all(isinstance(node, ast.Lambda) for node in predicates):
        gaps.add(
            f"v.{method} expects {expected} lambda predicate(s) for kind {kind!r}",
            loc,
            owner,
            "model",
        )
        return []
    if kind not in ("always", "eventually", "leads_to"):
        gaps.add(f"temporal kind {kind!r} is not modelled", loc, owner, "model")
        return []
    base = {"leads_to": "leads_to", "always": "always", "eventually": "eventually"}[kind]
    name = explicit_name or (base if index == 0 else f"{base}_{index + 1}")
    return [_TemporalDecl(name=name, kind=kind, predicates=list(predicates), loc=loc)]


#===-----------------------------------------------------------------------===#
# Region lowering
#===-----------------------------------------------------------------------===#


def _lambda_binding(
    predicate: ast.Lambda, module: symbols.SourceModule, loc: ir.Loc, owner: str, gaps: ir.GapLog
) -> str | None:
    arguments = [*predicate.args.posonlyargs, *predicate.args.args]
    if len(arguments) != 1 or predicate.args.vararg or predicate.args.kwarg or predicate.args.kwonlyargs:
        gaps.add("a model predicate must take exactly one state argument", loc, owner, "model")
        return None
    return arguments[0].arg


def _region_predicate(
    project: symbols.Project,
    module: symbols.SourceModule,
    predicate: ast.Lambda,
    state: ir.VVType,
    registry,
    gaps: ir.GapLog,
    dsl,
    owner: str,
    loc: ir.Loc,
    argument: str = "%s",
    depth: int = 2,
    body: BodyEmitter | None = None,
) -> tuple[BodyEmitter | None, lower.Value | None]:
    """Lower one lambda body bound to the state argument at `depth`."""
    binder = _lambda_binding(predicate, module, loc, owner, gaps)
    if binder is None:
        return None, None
    body = body if body is not None else BodyEmitter(depth=depth)
    lowerer = lower.Lowerer(
        project=project,
        emitter=body,
        owner=owner,
        gaps=gaps,
        registry=registry,
        dsl=dsl,
        module=module,
        result_type=None,
        is_property=False,
    )
    lowerer.env[binder] = lower.Value(argument, state)
    value = lowerer.as_bool(lowerer.expr(predicate.body), ir.loc_of(module.display, predicate.body))
    return body, value


def _lower_init(
    project: symbols.Project,
    module: symbols.SourceModule,
    initial: ast.expr,
    state: ir.VVType,
    registry,
    gaps: ir.GapLog,
    dsl,
    owner: str,
) -> BodyEmitter:
    body = BodyEmitter(depth=2)
    lowerer = lower.Lowerer(
        project=project,
        emitter=body,
        owner=owner,
        gaps=gaps,
        registry=registry,
        dsl=dsl,
        module=module,
        result_type=None,
        is_property=False,
    )
    loc = ir.loc_of(module.display, initial)
    value = lowerer.expr(initial)
    if value.type.text != state.text:
        gaps.add(
            f"initial state is {value.type.text} but the model state is {state.text}",
            loc,
            owner,
            "model",
        )
        value = lowerer.gap_value("initial state value", loc, state, "model", source=value)
    body.line(f"vv.yield {value.ssa} : {state.text} {loc.mlir()}")

    wrapper = BodyEmitter(depth=1)
    wrapper.line("vv.init {")
    wrapper.absorb(body)
    wrapper.line(f"}} {loc.mlir()}")
    return wrapper


def _lower_invariant(
    project: symbols.Project,
    module: symbols.SourceModule,
    declaration: _InvariantDecl,
    state: ir.VVType,
    registry,
    gaps: ir.GapLog,
    dsl,
    owner: str,
) -> BodyEmitter:
    body, value = _region_predicate(
        project, module, declaration.predicate, state, registry, gaps, dsl, owner, declaration.loc
    )
    wrapper = BodyEmitter(depth=1)
    attributes = ""
    if declaration.on is not None:
        attributes = f" {{on = {ir.mlir_string(declaration.on)}}}"
    wrapper.line(f"vv.invariant {ir.mlir_string(declaration.name)}{attributes} {{")
    wrapper.line(f"^bb0(%s: {state.text}):")
    if body is None or value is None:
        body = BodyEmitter(depth=2)
        false = body.bool_const(False, declaration.loc)
        value = lower.Value(false, ir.BOOL)
    wrapper.absorb(body)
    tail = BodyEmitter(depth=2)
    tail.line(f"vv.yield {value.ssa} : i1 {declaration.loc.mlir()}")
    wrapper.absorb(tail)
    wrapper.line(f"}} {declaration.loc.mlir()}")
    return wrapper


def _lower_temporal(
    project: symbols.Project,
    module: symbols.SourceModule,
    declaration: _TemporalDecl,
    state: ir.VVType,
    registry,
    gaps: ir.GapLog,
    dsl,
    owner: str,
) -> BodyEmitter:
    wrapper = BodyEmitter(depth=1)
    wrapper.line(
        f"vv.temporal {ir.mlir_string(declaration.name)} "
        f"attributes {{kind = {ir.mlir_string(declaration.kind)}}} {{"
    )
    wrapper.line(f"^bb0(%s: {state.text}):")
    values: list[lower.Value] = []
    shared = BodyEmitter(depth=2)
    for predicate in declaration.predicates:
        body, value = _region_predicate(
            project, module, predicate, state, registry, gaps, dsl, owner,
            declaration.loc, body=shared,
        )
        if value is None:
            name = shared.emit_ssa(
                f'vv.unsupported {{what = "temporal predicate"}} : i1 {declaration.loc.mlir()}'
            )
            value = lower.Value(name, ir.BOOL)
        values.append(value)
    wrapper.absorb(shared)
    yielded = ", ".join(value.ssa for value in values)
    types = ", ".join("i1" for _ in values)
    tail = BodyEmitter(depth=2)
    tail.line(f"vv.yield {yielded} : {types} {declaration.loc.mlir()}")
    wrapper.absorb(tail)
    wrapper.line(f"}} {declaration.loc.mlir()}")
    return wrapper


#===-----------------------------------------------------------------------===#
# Operation bodies
#===-----------------------------------------------------------------------===#


def _lower_operation(
    project: symbols.Project,
    declaration: _OperationDecl,
    state: ir.VVType,
    registry,
    gaps: ir.GapLog,
    dsl,
    owner: str,
) -> str:
    function = declaration.function
    parameters, _ = project.signature(function)
    if len(parameters) != 1:
        gaps.add(
            f"operation {function.name} takes {len(parameters)} parameters; a model "
            "step takes exactly one state parameter",
            declaration.loc,
            owner,
            "model",
        )
    parameter_name = parameters[0][0] if parameters else "state"
    emitter = FunctionEmitter(
        symbol=declaration.symbol,
        parameters=[(parameter_name, state)],
        result=state,
        loc=function.loc,
    )
    # The operation body is written in the production module, so it may import
    # the DSL with its own alias; guards like `v.ask` must be recognised there.
    function_dsl = lower.collect_dsl(function.module) or dsl
    lowerer = lower.Lowerer(
        project=project,
        emitter=emitter,
        owner=declaration.symbol,
        gaps=gaps,
        registry=registry,
        dsl=function_dsl,
        module=function.module,
        result_type=state,
        is_property=False,
    )
    lowerer.env[parameter_name] = lower.Value(emitter.argument(0), state)
    body = _OperationBody(
        lowerer=lowerer,
        emitter=emitter,
        state=state,
        state_name=parameter_name,
        gaps=gaps,
        owner=declaration.symbol,
        declaration=declaration,
        project=project,
    )
    body.run(function.node.body)
    return emitter.render()


class _OperationBody:
    """Statement lowering for one model step: state in, successor state out."""

    def __init__(
        self,
        lowerer: lower.Lowerer,
        emitter: FunctionEmitter,
        state: ir.VVType,
        state_name: str,
        gaps: ir.GapLog,
        owner: str,
        declaration: _OperationDecl,
        project: symbols.Project,
    ) -> None:
        self.lower = lowerer
        self.emitter = emitter
        self.state = state
        self.state_name = state_name
        self.gaps = gaps
        self.owner = owner
        self.declaration = declaration
        self.project = project
        self.state_ssa = emitter.argument(0)
        self.overrides: dict[str, lower.Value] = {}
        self.branch_depth = 0
        self.stopped = False
        self.emitted_return = False
        self.unsound = False
        self.module = lowerer.module

    # -- driver ---------------------------------------------------------- #

    def run(self, statements: list[ast.stmt]) -> None:
        guard_loc = self.declaration.loc
        if self.declaration.enabled is not None:
            self._emit_enabled(self.declaration.enabled, guard_loc)
        statements = self._hoist_guards(statements)
        if not self.emitted_return:
            self.body(statements, tail_last=True)
        if not self.emitted_return:
            successor = self.materialize(guard_loc)
            self.emitter.return_value(successor.ssa, self.state, guard_loc)

    def _emit_enabled(self, enabled: ast.Lambda, loc: ir.Loc) -> None:
        binder = _lambda_binding(enabled, self.module, loc, self.owner, self.gaps)
        if binder is None:
            return
        lowerer = self._predicate_lowerer(loc)
        lowerer.env[binder] = lower.Value(self.state_ssa, self.state)
        condition = lowerer.as_bool(lowerer.expr(enabled.body), ir.loc_of(self.module.display, enabled.body))
        self.emitter.emit_op(f"vv.require {condition.ssa} {loc.mlir()}")

    def _hoist_guards(self, statements: list[ast.stmt]) -> list[ast.stmt]:
        """Turn the leading `if not <cond>: return` idiom into a guard.

        A bare early return would otherwise have to be modelled as a branch
        that stutters, which changes the transition: the statement after it
        would run on the merged state.  Treating it as enabledness is both the
        intended meaning and what the model IR can express.
        """
        statements = list(statements)
        while statements:
            statement = statements[0]
            if not isinstance(statement, ast.If) or statement.orelse:
                break
            if len(statement.body) != 1 or not isinstance(statement.body[0], ast.Return):
                break
            if statement.body[0].value is not None:
                break
            loc = ir.loc_of(self.module.display, statement)
            test = statement.test
            negated = isinstance(test, ast.UnaryOp) and isinstance(test.op, ast.Not)
            lowerer = self._predicate_lowerer(loc)
            condition = lowerer.as_bool(lowerer.expr(test.operand if negated else test), loc)
            if not negated:
                condition = lowerer.not_bool(condition, loc)
            self.emitter.emit_op(f"vv.require {condition.ssa} {loc.mlir()}")
            statements = statements[1:]
        return statements

    def _predicate_lowerer(self, loc: ir.Loc) -> lower.Lowerer:
        """A fresh Lowerer sharing this emitter, for guard expressions."""
        fresh = lower.Lowerer(
            project=self.project,
            emitter=self.emitter,
            owner=self.owner,
            gaps=self.gaps,
            registry=self.lower.registry,
            dsl=self.lower.dsl,
            module=self.module,
            result_type=None,
            is_property=False,
        )
        fresh.env.update(self.lower.env)
        return fresh

    # -- statements ------------------------------------------------------ #

    def body(self, statements: list[ast.stmt], tail_last: bool) -> None:
        for index, statement in enumerate(statements):
            if self.stopped:
                self.gaps.add(
                    "unreachable statement", ir.loc_of(self.module.display, statement), self.owner, "statement"
                )
                continue
            self.statement(statement, tail=tail_last and index == len(statements) - 1)

    def statement(self, node: ast.stmt, tail: bool) -> None:
        loc = ir.loc_of(self.module.display, node)
        if isinstance(node, ast.Assign):
            self._assign(node)
        elif isinstance(node, ast.AnnAssign):
            self._ann_assign(node)
        elif isinstance(node, ast.If):
            self._if(node, tail)
        elif isinstance(node, ast.Return):
            self._return(node)
        elif isinstance(node, ast.Expr):
            self._expr_statement(node)
        elif isinstance(node, (ast.Pass, ast.Import, ast.ImportFrom)):
            return
        elif isinstance(node, ast.Raise):
            self.gaps.add("raise inside an operation", loc, self.owner, "statement")
            self._gap_statement(node)
        elif isinstance(node, (ast.For, ast.AsyncFor, ast.While, ast.Try, ast.With, ast.Match, ast.Assert)):
            self.gaps.add(
                f"{type(node).__name__.lower()} statement inside an operation",
                loc,
                self.owner,
                "statement",
            )
            self._gap_statement(node)
        else:
            self.gaps.add(
                f"{type(node).__name__} inside an operation", loc, self.owner, "statement"
            )
            self._gap_statement(node)

    def _gap_statement(self, node: ast.stmt) -> None:
        loc = ir.loc_of(self.module.display, node)
        self.emitter.emit_ssa(
            f"vv.unsupported {{what = {ir.mlir_string(type(node).__name__ + ' statement')}}} "
            f": !vv.unknown {loc.mlir()}"
        )

    def _assign(self, node: ast.Assign) -> None:
        if len(node.targets) != 1:
            self.gaps.add(
                "multiple assignment targets inside an operation",
                ir.loc_of(self.module.display, node),
                self.owner,
                "statement",
            )
            self._gap_statement(node)
            return
        target = node.targets[0]
        self._store(target, node.value)

    def _ann_assign(self, node: ast.AnnAssign) -> None:
        if node.value is None:
            return
        self._store(node.target, node.value)

    def _store(self, target: ast.expr, value_node: ast.expr) -> None:
        loc = ir.loc_of(self.module.display, target)
        value = self.lower.expr(value_node)
        if isinstance(target, ast.Name):
            if target.id == self.state_name:
                if value.type.text != self.state.text:
                    self.gaps.add(
                        f"rebinding the state to {value.type.text}", loc, self.owner, "type"
                    )
                    return
                self.state_ssa = value.ssa or self.state_ssa
                self.overrides.clear()
                self.lower.env[self.state_name] = lower.Value(self.state_ssa, self.state)
                return
            self.lower.env[target.id] = value
            return
        if isinstance(target, ast.Attribute) and isinstance(target.value, ast.Name) and (
            target.value.id == self.state_name
        ):
            field_type = self.state.field_type(target.attr)
            if field_type is None:
                self.gaps.add(
                    f"model state has no field {target.attr!r}", loc, self.owner, "model"
                )
                return
            if value.type.text != field_type.text and not value.type.is_unknown:
                self.gaps.add(
                    f"field {target.attr!r} gets {value.type.text}, expected {field_type.text}",
                    loc,
                    self.owner,
                    "type",
                )
                return
            self.overrides[target.attr] = value
            return
        self.gaps.add("mutation of a non-state object", loc, self.owner, "statement")
        self.emitter.emit_ssa(
            f'vv.unsupported {{what = {ir.mlir_string("mutation of a local object")}}} '
            f": !vv.unknown {loc.mlir()}"
        )

    def _return(self, node: ast.Return) -> None:
        loc = ir.loc_of(self.module.display, node)
        if node.value is not None:
            value = self.lower.expr(node.value)
            if value.type.text == self.state.text:
                self.state_ssa = value.ssa or self.state_ssa
                self.overrides.clear()
                self.lower.env[self.state_name] = lower.Value(self.state_ssa, self.state)
            # A value of another type is an observation: the step still
            # stutters, which is how the model backend reads read-only
            # operations.
        if self.branch_depth > 0:
            # A return inside a branch ends that path; the enclosing `_if`
            # decides whether merging is sound (only when it is the last
            # statement of the path).
            self.stopped = True
            return
        successor = self.materialize(loc)
        self.emitter.return_value(successor.ssa, self.state, loc)
        self.emitted_return = True
        self.stopped = True

    def _expr_statement(self, node: ast.Expr) -> None:
        call = node.value
        loc = ir.loc_of(self.module.display, node)
        if isinstance(call, ast.Call):
            method = _dsl_method(call, self.lower.dsl)
            if method in ("ask", "require"):
                if not call.args:
                    self.gaps.add(f"v.{method} without a condition", loc, self.owner, "model")
                    return
                lowerer = self._predicate_lowerer(loc)
                condition = lowerer.as_bool(lowerer.expr(call.args[0]), loc)
                self.emitter.emit_op(f"vv.require {condition.ssa} {loc.mlir()}")
                return
        self.lower.expr(node.value)

    # -- branches -------------------------------------------------------- #

    def _if(self, node: ast.If, tail: bool) -> None:
        loc = ir.loc_of(self.module.display, node)
        condition = self.lower.as_bool(self.lower.expr(node.test), ir.loc_of(self.module.display, node.test))
        entry = self._capture()

        result = self.emitter.fresh()
        self.emitter.line(f"{result} = scf.if {condition.ssa} -> ({self.state.text}) {{")
        self.emitter.reindent()

        self._restore(entry)
        self.branch_depth += 1
        self.body(node.body, tail_last=tail)
        then_stopped = self.stopped
        then_successor = self.materialize(loc)
        self.branch_depth -= 1
        self.emitter.line(f"scf.yield {then_successor.ssa} : {self.state.text} {loc.mlir()}")

        self.emitter.dedent()
        self.emitter.line("} else {")
        self.emitter.reindent()
        self._restore(entry)
        self.branch_depth += 1
        self.body(node.orelse, tail_last=tail)
        else_stopped = self.stopped
        else_successor = self.materialize(loc)
        self.branch_depth -= 1
        self.emitter.line(f"scf.yield {else_successor.ssa} : {self.state.text} {loc.mlir()}")
        self.emitter.dedent()
        self.emitter.line(f"}} {loc.mlir()}")

        self.state_ssa = result
        self.overrides.clear()
        self.lower.env[self.state_name] = lower.Value(result, self.state)
        self.stopped = False
        if (then_stopped or else_stopped) and not tail:
            # Continuing after a path ended would run statements the source did
            # not run on that path, so the step is a gap from here on.
            self.gaps.add(
                "conditional return inside an operation body", loc, self.owner, "model"
            )
            self.stopped = True
            self.unsound = True

    # -- state plumbing -------------------------------------------------- #

    def _capture(self) -> _StateSnapshot:
        return _StateSnapshot(
            ssa=self.state_ssa,
            overrides=dict(self.overrides),
            stopped=self.stopped,
            unsound=self.unsound,
        )

    def _restore(self, snapshot: _StateSnapshot) -> None:
        self.state_ssa = snapshot.ssa
        self.overrides = dict(snapshot.overrides)
        self.stopped = snapshot.stopped
        self.unsound = snapshot.unsound
        self.lower.env[self.state_name] = lower.Value(self.state_ssa, self.state)

    def materialize(self, loc: ir.Loc) -> lower.Value:
        """Build the successor state from the current overrides."""
        if not self.overrides:
            value = lower.Value(self.state_ssa, self.state)
            self.lower.env[self.state_name] = value
            return value
        operands: list[lower.Value] = []
        fields: list[str] = []
        for name in self.state.field_names():
            value = self.overrides.get(name)
            if value is None:
                field_type = self.state.field_type(name) or ir.UNKNOWN
                ssa = self.emitter.emit_ssa(
                    f"vv.field {self.state_ssa} {{field = {ir.mlir_string(name)}}} : "
                    f"{self.state.text} -> {field_type.text} {loc.mlir()}"
                )
                value = lower.Value(ssa, field_type)
            operands.append(value)
            fields.append(name)
        rendered = ", ".join(ir.mlir_string(name) for name in fields)
        ssa = self.emitter.emit_ssa(
            f"vv.construct({', '.join(value.ssa for value in operands)}) "
            f"{{fields = [{rendered}]}} : "
            f"({', '.join(value.type.text for value in operands)}) -> {self.state.text} {loc.mlir()}"
        )
        successor = lower.Value(ssa, self.state)
        self.state_ssa = ssa
        self.overrides.clear()
        self.lower.env[self.state_name] = successor
        return successor


def _dsl_method(call: ast.Call, dsl) -> str | None:
    if not isinstance(call.func, (ast.Name, ast.Attribute)):
        return None
    try:
        dotted = symbols.dotted_name(call.func)
    except ValueError:
        return None
    for method in ("ask", "require", "ensure", "assume", "snapshot", "old"):
        if dsl.matches(dotted, method):
            return method
    return None



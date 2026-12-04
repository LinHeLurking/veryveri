"""`for` loops with one carried value as `vv.fold`.

A fold is the left fold of a finite sequence with one accumulator: it is total,
so it needs no loop invariant.  A loop is lowered to one only when its shape is
exactly that: one carried local assigned (plainly or augmented, possibly under
if/elif/else), no break/continue/return/raise, no else clause and no other
effect.  Every other loop stays a located gap with the reason it is not a fold;
nothing is approximated.
"""

from __future__ import annotations

import ast

from . import ir
from .searches import classify
from .sequences import _value

_STOPS = {
    ast.Break: "break leaves the loop early",
    ast.Continue: "continue skips the rest of an iteration",
    ast.Return: "an early return leaves the loop",
    ast.Raise: "a raise leaves the loop",
}


def _walk(statements, assigned):
    """Collect assigned names; return the first thing that stops a fold, if any."""
    for statement in statements:
        if isinstance(statement, ast.Assign):
            for target in statement.targets:
                if not isinstance(target, ast.Name):
                    return ("an assignment to something other than a plain local name", target)
                assigned.append((target.id, target))
        elif isinstance(statement, ast.AugAssign):
            if not isinstance(statement.target, ast.Name):
                return ("an augmented assignment to something other than a plain local name", statement.target)
            assigned.append((statement.target.id, statement.target))
        elif isinstance(statement, ast.If):
            for branch in (statement.body, statement.orelse):
                found = _walk(branch, assigned)
                if found is not None:
                    return found
        elif isinstance(statement, ast.Pass):
            continue
        elif isinstance(statement, tuple(_STOPS)):
            return (_STOPS[type(statement)], statement)
        elif isinstance(statement, (ast.For, ast.AsyncFor, ast.While)):
            return ("a nested loop in the body", statement)
        elif isinstance(statement, ast.Expr):
            return ("an effect: a call or expression statement in the body", statement)
        elif isinstance(statement, ast.AnnAssign):
            return ("an annotated assignment in the body", statement)
        else:
            return (f"a {type(statement).__name__.lower()} statement in the body", statement)
    return None


def assigned_names(node):
    """Every name the body assigns, whether or not the loop is a fold."""
    names = []
    if isinstance(node.target, ast.Name):
        names.append(node.target.id)
    for statement in node.body:
        for inner in ast.walk(statement):
            if isinstance(inner, ast.Assign):
                for target in inner.targets:
                    if isinstance(target, ast.Name):
                        names.append(target.id)
            elif isinstance(inner, ast.AugAssign) and isinstance(inner.target, ast.Name):
                names.append(inner.target.id)
    return list(dict.fromkeys(names))


def analyse_loop(node):
    """(assignments in order, first blocker) for a `for` statement."""
    assigned = []
    if node.orelse:
        return assigned, ("a for/else clause", node.orelse[0])
    if not isinstance(node.target, ast.Name):
        return assigned, ("the loop target is not a single name", node.target)
    return assigned, _walk(node.body, assigned)


class FoldLowering:
    """`for` statements as `vv.fold`, mixed into `Lowerer`."""

    def _carried_blocker(self, node, assigned):
        names = list(dict.fromkeys(name for name, _ in assigned))
        if not names:
            return ("the body assigns no variable, so there is no carried value", node)
        if len(names) > 1:
            site = next(site for name, site in assigned if name == names[1])
            return (
                f"the loop carries {len(names)} variables ({', '.join(names)}); a fold carries exactly one",
                site,
            )
        carried = names[0]
        site = assigned[0][1]
        if carried == node.target.id:
            return (f"the loop variable '{carried}' is also assigned in the body", site)
        current = self.env.get(carried)
        if current is None:
            return (f"'{carried}' is not bound before the loop, so there is no initial accumulator", site)
        if current.type.is_unknown or current.type.is_void:
            return (f"the carried variable '{carried}' has no shared-IR type", site)
        return None

    def _for_statement(self, node) -> None:
        display = self.module.display
        loc = ir.loc_of(display, node)
        verdict = classify(node)
        prefix = "for statement is not a fold"
        assigned = []
        if verdict[0] == "blocked":
            blocker = (verdict[1], verdict[2])
            prefix += " or a search"
        elif verdict[0] == "search":
            # The exit could not be merged with the code after the loop, so the
            # search has no else edge to continue on.
            blocker = (
                "the exit path cannot be placed: a search needs every path after the loop to return a value",
                node,
            )
            prefix += " or a search"
        else:
            assigned, blocker = analyse_loop(node)
            if blocker is None:
                blocker = self._carried_blocker(node, assigned)
        if blocker is not None:
            reason, where = blocker
            what = f"{prefix}: {reason}"
            if verdict[0] != "none":
                # The loop may have returned already, so the value the function
                # returns afterwards is unknown rather than the fall-through one.
                self._poisoned_return = what
            where_loc = ir.loc_of(display, where)
            # The loop body was not modelled, so every value it would have
            # carried is unknown afterwards.  Keeping the pre-loop value would
            # let a claim be proved from a value the loop never produced.
            if not self._forget_loop_assignments(node, what, where_loc):
                self.statement_gap(what, where_loc)
            else:
                self.gaps.add(what, where_loc, self.owner, "statement")
            return
        iter_loc = ir.loc_of(display, node.iter)
        sequence = self._iterable(node.iter, iter_loc)
        if sequence is None or sequence.type.kind != "seq":
            what = sequence.type.text if sequence is not None else "an unsupported iterable"
            self.statement_gap(
                f"for statement is not a fold: it iterates over {what}, not a finite sequence", iter_loc
            )
            return
        carried = assigned[0][0]
        init = self.env[carried]
        accumulator = init.type
        element = sequence.type.element_type or ir.UNKNOWN
        binder = node.target.id
        result = self.emitter.fresh()
        element_ssa = self.emitter.fresh()
        acc_ssa = self.emitter.fresh()
        self.emitter.line(
            f"{result} = vv.fold {sequence.ssa}, {init.ssa} {{binder = {ir.mlir_string(binder)}}} : "
            f"{sequence.type.text}, {accumulator.text} -> {accumulator.text} {{"
        )
        self.emitter.reindent()
        self.emitter.line(f"^bb0({element_ssa}: {element.text}, {acc_ssa}: {accumulator.text}):")
        self.emitter.reindent()
        self.env[binder] = _value(element_ssa, element)
        self.env[carried] = _value(acc_ssa, accumulator)
        self._fold_statements(node.body, carried, accumulator)
        final = self.env[carried]
        self.emitter.line(f"vv.yield {final.ssa} : {accumulator.text} {loc.mlir()}")
        self.emitter.dedent()
        self.emitter.dedent()
        self.emitter.line(f"}} {loc.mlir()}")
        # Python leaks the loop variable, but its value depends on whether the
        # sequence was empty: after the loop it is unbound, never guessed.
        self.env.pop(binder, None)
        self.env[carried] = _value(result, accumulator)
        self._touch(carried)

    def _forget_loop_assignments(self, node, what, loc) -> bool:
        """Rebind every name the loop assigns to an explicit gap value.

        Returns False when there was nothing to rebind, so the caller emits the
        single unknown-typed gap op instead.
        """
        rebound = False
        for name in assigned_names(node):
            current = self.env.get(name)
            if current is None:
                continue
            ssa = self.emitter.emit_ssa(
                f"vv.unsupported {{what = {ir.mlir_string(what)}}} : {current.type.text} {loc.mlir()}"
            )
            self.env[name] = _value(ssa, current.type)
            self._touch(name)
            rebound = True
        return rebound

    def _as_accumulator(self, value, accumulator, loc):
        if value.type.text == accumulator.text:
            return value
        return self.gap_value(
            f"fold step of type {value.type.text} where the accumulator is {accumulator.text}",
            loc,
            accumulator,
            "type",
            source=value,
        )

    def _fold_statements(self, statements, carried, accumulator) -> None:
        display = self.module.display
        for statement in statements:
            loc = ir.loc_of(display, statement)
            if isinstance(statement, ast.Assign):
                value = self.expr(statement.value)
                self.env[carried] = self._as_accumulator(value, accumulator, loc)
            elif isinstance(statement, ast.AugAssign):
                target = ast.copy_location(ast.Name(id=carried, ctx=ast.Load()), statement.target)
                step = ast.copy_location(
                    ast.BinOp(left=target, op=statement.op, right=statement.value), statement
                )
                self.env[carried] = self._as_accumulator(self.expr(step), accumulator, loc)
            elif isinstance(statement, ast.If):
                self._fold_if(statement, carried, accumulator)

    def _fold_if(self, statement, carried, accumulator) -> None:
        display = self.module.display
        loc = ir.loc_of(display, statement)
        condition = self.as_bool(self.expr(statement.test), ir.loc_of(display, statement.test))
        before = self.env[carried]
        result = self.emitter.fresh()
        self.emitter.line(f"{result} = scf.if {condition.ssa} -> ({accumulator.text}) {{")
        self.emitter.reindent()
        self._fold_statements(statement.body, carried, accumulator)
        then_value = self.env[carried]
        self.emitter.line(f"scf.yield {then_value.ssa} : {accumulator.text} {loc.mlir()}")
        self.emitter.dedent()
        self.env[carried] = before
        self.emitter.line("} else {")
        self.emitter.reindent()
        self._fold_statements(statement.orelse, carried, accumulator)
        else_value = self.env[carried]
        self.emitter.line(f"scf.yield {else_value.ssa} : {accumulator.text} {loc.mlir()}")
        self.emitter.dedent()
        self.emitter.line(f"}} {loc.mlir()}")
        self.env[carried] = _value(result, accumulator)

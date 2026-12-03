"""`try` with a caught guard: the failure path returns a value of its own.

Source that asserts a condition, catches the failure and returns a violating
value has two exits: the normal one, and the caught one.  Both are real paths
and both observe the function's `ensure` clauses, so the caught value is where
a counterexample lives.  Lowering it as one `scf.if` whose branches each carry
their own clause is what lets a checker report "the guard fired, the handler
returned this, and the clause is false" instead of giving up with a gap.

Only the modelable shape is lowered: one handler, no `else`/`finally`, one
`assert` in the body, a handler that ends in a `return`, and the try directly
followed by the function's returning statement.  Everything else stays the
located gap it is today.
"""

from __future__ import annotations

import ast

from . import ir
from .sequences import _value


class TryLowering:
    """Caught-guard `try` statements, mixed into `Lowerer`."""

    def _try_caught_statement(self, node: ast.stmt, rest: list[ast.stmt]) -> bool:
        """Lower the caught-guard shape; False leaves the whole `try` a gap."""
        if not isinstance(node, ast.Try):
            return False
        display = self.module.display
        loc = ir.loc_of(display, node)
        if self.contract is None or self.result_type is None:
            return False
        if node.orelse or node.finalbody or len(node.handlers) != 1:
            return False
        if len(rest) != 1 or not isinstance(rest[0], ast.Return) or rest[0].value is None:
            return False
        handler = node.handlers[0]
        if not handler.body or not isinstance(handler.body[-1], ast.Return):
            return False
        if handler.body[-1].value is None:
            return False
        asserts = [statement for statement in node.body if isinstance(statement, ast.Assert)]
        if len(asserts) != 1:
            return False
        guard = asserts[0]
        guard_loc = ir.loc_of(display, guard)
        body = [statement for statement in node.body if statement is not guard]

        if self.optimize:
            # The assertion does not run under `-O`, so the handler is not
            # reached and the value the function returns is not the one the
            # source promises.  The result itself is the gap: a checker must
            # report `unknown` with this location, never prove or refute the
            # clause from a value whose guard was removed.
            for statement in body:
                self.statement(statement)
            gap = self.gap_value(
                "assert removed by the asserts-disabled configuration",
                guard_loc,
                self.result_type,
                "statement",
            )
            self.env["result"] = gap
            self._emit_contract_ensures(gap, loc, emit_guard=False)
            self.emitter.return_value(gap.ssa, gap.type, loc)
            self._returned = True
            return True

        condition = self.as_bool(
            self.expr(guard.test), ir.loc_of(display, guard.test)
        )
        before = dict(self.env)
        result = self.emitter.fresh()
        self.emitter.line(
            f"{result} = scf.if {condition.ssa} -> ({self.result_type.text}) {{"
        )
        self.emitter.reindent()
        # The guard is where the source runs it, on the normal path; the
        # caught branch is the negation of its condition.
        self._emit_guard(condition, "entry", "raise", guard_loc)
        for statement in body:
            self.statement(statement)
        normal = self.expr(rest[0].value)
        normal = self._coerce_branch(normal, loc)
        self._emit_branch_ensures(normal, loc)
        self.emitter.line(f"scf.yield {normal.ssa} : {self.result_type.text} {loc.mlir()}")
        self.emitter.dedent()
        self._restore_env(before)
        self.emitter.line("} else {")
        self.emitter.reindent()
        for statement in handler.body[:-1]:
            self.statement(statement)
        caught_loc = ir.loc_of(display, handler.body[-1])
        caught = self.expr(handler.body[-1].value)
        caught = self._coerce_branch(caught, caught_loc)
        self._emit_branch_ensures(caught, caught_loc)
        self.emitter.line(f"scf.yield {caught.ssa} : {self.result_type.text} {caught_loc.mlir()}")
        self.emitter.dedent()
        self.emitter.line(f"}} {loc.mlir()}")
        self._restore_env(before)
        self.emitter.return_value(result, self.result_type, ir.loc_of(display, rest[0]))
        self._returned = True
        return True

    def _coerce_branch(self, value, loc):
        if value.type.text == self.result_type.text:
            return value
        return self.gap_value(
            f"branch value of type {value.type.text} where the annotation says "
            f"{self.result_type.text}",
            loc,
            self.result_type,
            "type",
            source=value,
        )

    def _emit_branch_ensures(self, value, loc) -> None:
        """Emit the function's return clauses for one branch's value."""
        assert self.contract is not None
        self.env["result"] = _value(value.ssa, value.type)
        for clause in self.contract.ensures:
            if clause.on not in ("return", "exit"):
                continue
            condition = self.as_bool(self.expr_cached(clause.expression), clause.loc)
            payload = f"vv.ensure {condition.ssa}"
            if value.ssa is not None and not value.is_void:
                payload += f" result {value.ssa} : {value.type.text}"
            if clause.on != "return":
                payload += f' {{on = {ir.mlir_string(clause.on)}}}'
            self.emitter.emit_op(f"{payload} {loc.mlir()}")

"""Python lists as shared-IR sequences: literals and local `append`.

Lists alias in Python while sequences in the IR are values.  The two only agree
when no other name can observe a mutation, so `append` is lowered only on a list
this function built itself and never let escape.  Every other `append` is an
explicit located gap that says why: never claim more than was checked.
"""

from __future__ import annotations

import ast

from . import ir


def _value(ssa, type_):
    # `lower` imports this module, so the value class is resolved lazily.
    from .lower import Value

    return Value(ssa, type_)


def _direct(node):
    """Names whose storage `node` may be: the value itself or either arm."""
    if isinstance(node, ast.Name):
        return {node.id}
    if isinstance(node, ast.IfExp):
        return _direct(node.body) | _direct(node.orelse)
    if isinstance(node, ast.BoolOp):
        names = set()
        for operand in node.values:
            names |= _direct(operand)
        return names
    if isinstance(node, ast.NamedExpr):
        return _direct(node.value) | {node.target.id}
    if isinstance(node, ast.Starred):
        return _direct(node.value)
    return set()


def _contained(node):
    """Names stored inside a container literal built by `node`."""
    if isinstance(node, (ast.List, ast.Tuple, ast.Set)):
        items = list(node.elts)
    elif isinstance(node, ast.Dict):
        items = [item for item in (*node.keys, *node.values) if item is not None]
    elif isinstance(node, ast.IfExp):
        return _contained(node.body) | _contained(node.orelse)
    else:
        return set()
    names = set()
    for item in items:
        names |= _direct(item) | _contained(item)
    return names


def escaping_names(body):
    """Names that may share storage with something else in this function.

    A name escapes when it is passed to a call (other than `len`), copied to
    another name, stored in a container or an object, or captured by a nested
    function.  The scan is flow-insensitive on purpose: it only has to be
    conservative.
    """
    escaped = set()
    for statement in body:
        for node in ast.walk(statement):
            if isinstance(node, ast.Call):
                if isinstance(node.func, ast.Name) and node.func.id == "len":
                    continue
                for argument in [*node.args, *(keyword.value for keyword in node.keywords)]:
                    escaped |= _direct(argument) | _contained(argument)
            elif isinstance(node, (ast.Assign, ast.AnnAssign, ast.AugAssign)):
                if node.value is None:
                    continue
                direct = _direct(node.value)
                if direct:
                    escaped |= direct
                    targets = node.targets if isinstance(node, ast.Assign) else [node.target]
                    for target in targets:
                        escaped |= _direct(target)
                escaped |= _contained(node.value)
            elif isinstance(node, (ast.Lambda, ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                for inner in ast.walk(node):
                    if isinstance(inner, ast.Name):
                        escaped.add(inner.id)
    return escaped


class SequenceLowering:
    """List literals and local `append`, mixed into `Lowerer`."""

    def _init_sequences(self) -> None:
        self._escaped = set()
        self._local_lists = set()
        self._param_names = set()

    def _scan_escapes(self, body) -> None:
        self._escaped = escaping_names(body)

    def expr_expected(self, node, expected):
        """Lower `node`, giving a list literal the element type its context fixes."""
        if isinstance(node, ast.List):
            return self._list_literal(node, ir.loc_of(self.module.display, node), expected)
        return self.expr(node)

    def _list_literal(self, node, loc, expected):
        fallback = expected if expected is not None and expected.kind == "seq" else ir.UNKNOWN
        if any(isinstance(item, ast.Starred) for item in node.elts):
            return self.gap_value("starred element in a list literal", loc, fallback)
        elements = [self.expr(item) for item in node.elts]
        wanted = fallback.element_type if fallback.kind == "seq" else None
        if wanted is not None and wanted.is_unknown:
            wanted = None
        if wanted is None:
            if not elements:
                return self.gap_value(
                    "empty list literal: no element type can be derived "
                    "(annotate the target or the parameter)",
                    loc,
                    fallback,
                )
            kinds = sorted({value.type.text for value in elements})
            if len(kinds) != 1:
                return self.gap_value(
                    "heterogeneous list literal (" + ", ".join(kinds) + ")", loc, fallback
                )
            if elements[0].type.is_unknown:
                return self.gap_value("list literal whose element type is unknown", loc, fallback)
            wanted = elements[0].type
        sequence = ir.seq_type(wanted)
        for item, value in zip(node.elts, elements):
            if value.type.text != wanted.text:
                return self.gap_value(
                    f"list literal element of type {value.type.text} where the sequence holds {wanted.text}",
                    ir.loc_of(self.module.display, item),
                    sequence,
                )
        current = self.emitter.emit_ssa(f"vv.seq.empty : {sequence.text} {loc.mlir()}")
        for item, value in zip(node.elts, elements):
            item_loc = ir.loc_of(self.module.display, item)
            current = self.emitter.emit_ssa(
                f"vv.seq.append {current}, {value.ssa} : {sequence.text}, {wanted.text} {item_loc.mlir()}"
            )
        return _value(current, sequence)

    def _note_binding(self, name, value_node, value) -> None:
        """Remember which names were bound to a list this function built."""
        if isinstance(value_node, ast.List) and value.type.kind == "seq":
            self._local_lists.add(name)
        else:
            self._local_lists.discard(name)

    def _append_statement(self, node) -> bool:
        """Lower `xs.append(x)`; True when the statement was handled (or gapped)."""
        call = node.value
        if not (
            isinstance(call, ast.Call)
            and isinstance(call.func, ast.Attribute)
            and call.func.attr == "append"
            and isinstance(call.func.value, ast.Name)
        ):
            return False
        name = call.func.value.id
        loc = ir.loc_of(self.module.display, node)
        if len(call.args) != 1 or call.keywords or isinstance(call.args[0], ast.Starred):
            return self._append_gap(name, f"append to '{name}' with an unexpected argument list", loc)
        if name in self._local_lists and name not in self._escaped:
            current = self.env.get(name)
            if current is None or current.type.kind != "seq":
                return self._append_gap(name, f"append to '{name}', which is not bound to a sequence here", loc)
            element = current.type.element_type or ir.UNKNOWN
            value = self.expr(call.args[0])
            if element.is_unknown or value.type.text != element.text:
                return self._append_gap(
                    name, f"append of {value.type.text} to a sequence of {element.text}", loc
                )
            ssa = self.emitter.emit_ssa(
                f"vv.seq.append {current.ssa}, {value.ssa} : {current.type.text}, {element.text} {loc.mlir()}"
            )
            self.env[name] = _value(ssa, current.type)
            self._touch(name)
            return True
        if name in self._param_names:
            return self._append_gap(
                name,
                f"append to parameter '{name}': Python lists alias, so this mutates the caller's list, "
                "which a value-semantics sequence cannot express",
                loc,
            )
        if name in self._escaped:
            return self._append_gap(
                name,
                f"append to '{name}', which is aliased or passed to another call: Python lists alias, "
                "so the mutation may be visible elsewhere",
                loc,
            )
        return self._append_gap(
            name, f"append to '{name}', which is not a list built in this function: its storage may be shared", loc
        )

    def _append_gap(self, name, what, loc) -> bool:
        """Report the gap and make later reads of the list unknown, not stale."""
        current = self.env.get(name)
        type_ = current.type if current is not None and current.type.kind == "seq" else ir.UNKNOWN
        gap = self.gap_value(what, loc, type_, "statement")
        if current is not None:
            self.env[name] = gap
            self._touch(name)
        return True

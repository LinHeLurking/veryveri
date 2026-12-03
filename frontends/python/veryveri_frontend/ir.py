"""Values shared by the Python frontend: source locations, types and gaps.

The frontend has one job: turn a ``*.verify.py`` file plus the production
modules it imports into the shared ``vv`` dialect (``core/ir/VeryVeriOps.td``)
without executing either.  This module holds the pieces that both the symbol
table and the lowering need, so the dialect vocabulary lives in exactly one
place.

Python ``int`` maps to ``!vv.int`` because the design fixes unbounded
mathematical integers for Python (DESIGN §5.1); a fixed-width integer would
silently introduce a wrapping semantics the source does not have.  Anything
that cannot be typed becomes ``!vv.unknown`` and is reported as a type gap —
never guessed into a concrete type.
"""

from __future__ import annotations

import ast
from dataclasses import dataclass, field


#===-----------------------------------------------------------------------===#
# Source locations
#===-----------------------------------------------------------------------===#


@dataclass(frozen=True)
class Loc:
    """A 1-based source position, rendered as an MLIR FileLineColLoc.

    Every clause needs its own position: two consecutive ``v.ensure`` calls on
    the same line still get distinct columns, which is what lets the core
    attribute evidence to one condition instead of a whole function.
    """

    file: str
    line: int
    column: int

    def mlir(self) -> str:
        escaped = mlir_string(self.file)
        return f"loc({escaped}:{self.line}:{self.column})"

    def as_json(self) -> dict[str, object]:
        return {"file": self.file, "line": self.line, "column": self.column}


def loc_of(path: str, node: ast.AST) -> Loc:
    """Location of a node, defaulting to 1:1 for synthesised nodes."""
    return Loc(path, getattr(node, "lineno", 1) or 1, getattr(node, "col_offset", 0) + 1)


def mlir_string(text: str) -> str:
    """Quote a Python string as an MLIR string literal.

    MLIR accepts only a small escape set; bytes outside printable ASCII are
    written as ``\\XX`` so the module stays valid regardless of the source's
    encoding.
    """
    out = ['"']
    for byte in text.encode("utf-8"):
        char = chr(byte)
        if char == '"':
            out.append('\\"')
        elif char == "\\":
            out.append("\\\\")
        elif char == "\n":
            out.append("\\0A")
        elif char == "\t":
            out.append("\\09")
        elif 0x20 <= byte < 0x7F:
            out.append(char)
        else:
            out.append(f"\\{byte:02X}")
    out.append('"')
    return "".join(out)


#===-----------------------------------------------------------------------===#
# Types
#===-----------------------------------------------------------------------===#


@dataclass(frozen=True)
class VVType:
    """A type in the shared dialect.

    ``kind`` is the symbolic identity the lowering switches on; ``text`` is
    what gets printed.  Record schemas are carried inline so field access can
    be typed and verified without a second lookup.
    """

    kind: str
    text: str
    fields: tuple[tuple[str, "VVType"], ...] = ()
    args: tuple["VVType", ...] = ()
    #: How the source declares a record: "dataclass" (attribute access) or
    #: "typeddict" (subscript access).  The dialect schema is the same; only
    #: the syntax the frontend accepts differs.
    style: str = ""

    # -- record helpers -------------------------------------------------- #

    def field_type(self, name: str) -> "VVType | None":
        for field_name, field_type in self.fields:
            if field_name == name:
                return field_type
        return None

    def field_names(self) -> tuple[str, ...]:
        return tuple(name for name, _ in self.fields)

    # -- container helpers ---------------------------------------------- #

    @property
    def element_type(self) -> "VVType | None":
        return self.args[0] if self.args else None

    @property
    def key_type(self) -> "VVType | None":
        return self.args[0] if len(self.args) == 2 else None

    @property
    def value_type(self) -> "VVType | None":
        return self.args[1] if len(self.args) == 2 else None

    @property
    def is_unknown(self) -> bool:
        return self.kind == "unknown"

    @property
    def is_void(self) -> bool:
        return self.kind == "void"

    def __str__(self) -> str:  # pragma: no cover - debugging aid
        return self.text


INT = VVType("int", "!vv.int")
BOOL = VVType("bool", "i1")
STRING = VVType("string", "!vv.string")
BYTES = VVType("bytes", "!vv.bytes")
UNKNOWN = VVType("unknown", "!vv.unknown")
VOID = VVType("void", "")  # "no value"; not printable


def seq_type(element: VVType) -> VVType:
    """``list[T]``/``Sequence[T]`` -> ``!vv.seq<T>``."""
    return VVType("seq", f"!vv.seq<{element.text}>", args=(element,))


def set_type(element: VVType) -> VVType:
    return VVType("set", f"!vv.set<{element.text}>", args=(element,))


def map_type(key: VVType, value: VVType) -> VVType:
    return VVType("map", f"!vv.map<{key.text}, {value.text}>", args=(key, value))


def option_type(element: VVType) -> VVType:
    return VVType("option", f"!vv.option<{element.text}>", args=(element,))


def record_type(fields: list[tuple[str, VVType]], style: str = "dataclass") -> VVType:
    rendered = ", ".join(f"{name}: {value.text}" for name, value in fields)
    return VVType("record", f"!vv.record<{rendered}>", fields=tuple(fields), style=style)


def snapshot_type(element: VVType) -> VVType:
    return VVType("snapshot", f"!vv.snapshot<{element.text}>", args=(element,))


#===-----------------------------------------------------------------------===#
# Comparison predicates
#===-----------------------------------------------------------------------===#

# `vv.cmp` takes a keyword, not an index (VeryVeriOps.td).  Keeping the table
# here means both the frontend and the verifier speak the same spelling.
INTEGER_PREDICATES: dict[type[ast.cmpop], str] = {
    ast.Eq: "eq",
    ast.NotEq: "ne",
    ast.Lt: "slt",
    ast.LtE: "sle",
    ast.Gt: "sgt",
    ast.GtE: "sge",
}

# Only equality is defined for strings, booleans and other comparable values.
EQUALITY_PREDICATES: dict[type[ast.cmpop], str] = {
    ast.Eq: "eq",
    ast.NotEq: "ne",
}


def predicate_for(op: ast.cmpop, type_: VVType) -> str | None:
    """Predicate keyword for ``op`` over ``type_``, or None when unsupported.

    The op verifier rejects ordering predicates on non-integer, non-float
    values, so returning None here turns "compare two strings with `<`" into a
    recorded gap instead of an invalid module.
    """
    if type_.kind in ("int",):
        return INTEGER_PREDICATES.get(type(op))
    if type_.kind in ("string", "bool", "bytes", "unknown"):
        return EQUALITY_PREDICATES.get(type(op))
    return None


#===-----------------------------------------------------------------------===#
# Coverage gaps
#===-----------------------------------------------------------------------===#


@dataclass(frozen=True)
class Gap:
    """One construct that is outside the analysed slice.

    A gap is data, not a comment: the emitter also writes a ``vv.unsupported``
    op at the same location, so a claim whose execution prefix runs through it
    reports ``unknown`` instead of silently looking proved.
    """

    what: str
    loc: Loc
    owner: str
    kind: str = "construct"  # construct | statement | type | import

    def as_json(self) -> dict[str, object]:
        payload = {"what": self.what, "owner": self.owner, "kind": self.kind}
        payload.update(self.loc.as_json())
        return payload


@dataclass
class GapLog:
    """Ordered collection of gaps, deduplicated per (location, what, owner)."""

    items: list[Gap] = field(default_factory=list)
    _seen: set[tuple[str, int, int, str, str]] = field(default_factory=set)

    def add(self, what: str, loc: Loc, owner: str, kind: str = "construct") -> Gap:
        key = (loc.file, loc.line, loc.column, what, owner)
        if key in self._seen:
            # Re-visiting the same construct (for example when the same
            # production function is lowered once but reported per property)
            # must not inflate the gap list.
            for gap in self.items:
                if (gap.loc.file, gap.loc.line, gap.loc.column, gap.what, gap.owner) == key:
                    return gap
        self._seen.add(key)
        gap = Gap(what=what, loc=loc, owner=owner, kind=kind)
        self.items.append(gap)
        return gap

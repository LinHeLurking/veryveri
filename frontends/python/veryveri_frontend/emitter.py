"""Text emission for the shared ``vv`` dialect.

The frontend prints MLIR directly instead of building an in-memory Operation
because the shared IR is the contract and its textual form is already covered
by ``tests/ir/contracts.mlir``.  Printing keeps the Python side dependency-free
(standard library only) and makes it obvious in review which syntax a lowering
produces.

Two invariants drive the design:

* SSA order *is* evaluation order.  Every op is appended to the current block
  in the order Python evaluates it, so a claim's execution prefix can be read
  off the module without a separate ordering pass.
* Every op carries a ``loc(...)``.  A module without locations would let the
  core attribute a result to a whole function, which the design forbids
  (DESIGN §4.4: each clause has its own position and prefix).
"""

from __future__ import annotations

from dataclasses import dataclass, field

from . import ir


@dataclass
class FunctionEmitter:
    """One ``func.func`` body under construction, with region nesting."""

    symbol: str
    parameters: list[tuple[str, ir.VVType]]
    result: ir.VVType | None
    loc: ir.Loc
    attributes: dict[str, str] = field(default_factory=dict)

    _lines: list[str] = field(default_factory=list)
    _depth: int = 1
    _counter: int = 0

    # -- names ----------------------------------------------------------- #

    def argument(self, index: int) -> str:
        return f"%arg{index}"

    def fresh(self) -> str:
        """Allocate the next SSA name.

        Numeric names keep the output stable and avoid inventing identifiers
        that could collide after the core renumbers values on round-trip.
        """
        name = f"%{self._counter}"
        self._counter += 1
        return name

    # -- raw emission ---------------------------------------------------- #

    def line(self, text: str) -> None:
        self._lines.append("  " * self._depth + text)

    def emit_ssa(self, text: str) -> str:
        """Emit ``%n = <text>`` and return ``%n``."""
        name = self.fresh()
        self.line(f"{name} = {text}")
        return name

    def emit_op(self, text: str) -> None:
        """Emit an op that produces no results (naming it would be invalid)."""
        self.line(text)

    def reindent(self) -> None:
        self._depth += 1

    def dedent(self) -> None:
        if self._depth <= 1:  # pragma: no cover - a frontend bug, not input
            raise AssertionError("unbalanced region nesting")
        self._depth -= 1

    # -- specialised forms ---------------------------------------------- #

    def int_const(self, value: int, loc: ir.Loc) -> str:
        return self.emit_ssa(f"vv.int.const {value} {loc.mlir()}")

    def bool_const(self, value: bool, loc: ir.Loc) -> str:
        return self.emit_ssa(f"arith.constant {'true' if value else 'false'} {loc.mlir()}")

    def string_const(self, value: str, loc: ir.Loc) -> str:
        return self.emit_ssa(f"vv.string.const {ir.mlir_string(value)} {loc.mlir()}")

    def return_value(self, value: str | None, type_: ir.VVType | None, loc: ir.Loc) -> None:
        if value is None or type_ is None:
            self.emit_op(f"return {loc.mlir()}")
        else:
            self.emit_op(f"return {value} : {type_.text} {loc.mlir()}")

    # -- rendering ------------------------------------------------------- #

    def render(self) -> str:
        parameters = ", ".join(f"{self.argument(i)}: {type_.text}" for i, (_, type_) in enumerate(self.parameters))
        header = f"func.func @{self.symbol}({parameters})"
        if self.result is not None:
            header += f" -> {self.result.text}"
        if self.attributes:
            rendered = ", ".join(f"{key} = {ir.mlir_string(value)}" for key, value in self.attributes.items())
            header += f" attributes {{{rendered}}}"
        # The location is printed after the body: func.func's custom syntax
        # does not accept a trailing loc before the region.
        body = "\n".join(self._lines)
        return f"{header} {{\n{body}\n}} {self.loc.mlir()}"


@dataclass
class ModuleEmitter:
    """Collects functions into one ``module { ... }``."""

    functions: list[str] = field(default_factory=list)

    def add_function(self, text: str) -> None:
        self.functions.append(text)

    def render(self) -> str:
        if not self.functions:
            return "module {\n}\n"
        indented = "\n\n".join(_indent(text, 2) for text in self.functions)
        return f"module {{\n{indented}\n}}\n"


def _indent(text: str, spaces: int) -> str:
    prefix = " " * spaces
    return "\n".join(prefix + line if line else line for line in text.splitlines())

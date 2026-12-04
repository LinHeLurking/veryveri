# `veryveri-cc` — the C++ frontend

Reads a verification test translation unit plus the production functions it
calls, and writes the shared `vv` MLIR module that `veryveri-opt` accepts and
`veryveri-verify` consumes. Nothing is compiled, linked or executed: the source
is parsed with clang's tooling API and every operation in the output carries the
location it came from.

```console
$ veryveri-cc --compile-db build/compile_commands.json \
              --source tests/ledger.verify.cpp \
              --out build/ledger.mlir
$ veryveri-opt --mlir-print-debuginfo build/ledger.mlir
$ veryveri-verify build/ledger.mlir --out report
```

Options: `--compile-db` (default `compile_commands.json`), `--source` (repeatable),
`--out`, `--verbose`, `--clang-resource-dir`.

**Callees in other translation units.** A project keeps its production code in
other `.cpp` files than the verification file. When a call's body is not visible
in the translation unit being analysed, the frontend looks the symbol up in the
sources the compilation database lists, parses the one that defines it with its
own recorded arguments, and lowers that definition into the same module — one
`func.func` per symbol, lowered once even when two translation units can reach
it, and `vv.call` at the call site instead of `vv.opaque_call`. A source that
only declares the symbol, a definition that never turns up, and mutual recursion
all stay explicit: the call is opaque and the gap is located. `--no-follow`
turns the lookup off (the call then stays opaque on purpose).

A source the compilation database does not list is still parsed: the frontend
reuses the include paths and language level of a recorded command, adds the
source's own directory, and prints a warning saying so. clang's builtin headers
are found through the compiler the database names (`--clang-resource-dir`
overrides it).

## What it looks for

`V_VERIFY_PROPERTY(name, params)` expands to a function plus a
`veryveri::Registrar` object whose constructor arguments are the name,
`__FILE__`, `__LINE__`, the stringified parameters and the function pointer. The
frontend matches those `VarDecl`s, resolves the function, and lowers its body.

Inside a property body, the macros become the contract operations:
`V_REQUIRE` → `vv.require`, `V_ENSURE` → `vv.ensure` (with the observed
`result`), `V_ENSURE_ON_REJECT` → `vv.ensure {on = "reject"}`, and `V_SNAPSHOT`
→ `vv.snapshot` at the capture point with `vv.old` at each use.

A production function may carry an `@contract` doc comment, which becomes the
function's attributes and its entry/exit clauses:

```cpp
/// @contract
/// verify: proved
/// max_downgrade: 0
/// require amount >= 0
/// ensure result >= 0
long credit(long amount) { return amount + 1; }
```

`verify:` → `vv.target`, `max_downgrade:` → `vv.max_downgrade`, and each
`require`/`ensure` line becomes an operation at the clause's own location
(`else reject` / `on reject` set `on_reject` / `on = "reject"`).

`old(expr)` in an `ensure` is the entry-time value: `vv.snapshot` is emitted at
the function's entry, before the body can change anything, and `vv.old` at the
clause itself.  An `ensure … on reject` clause is observed at the refusing
`vv.guard {failure = "reject"}`, after the code that ran before the refusal — so
`account.balance == old(account.balance) on reject` is violated by a function
that debits and then refuses, and holds for one that checks first.  A function
with no refusing branch still emits the clause (at the return), so the missing
rejection path is reported instead of the clause disappearing.

### Source guards (`runtime_checked`)

A function whose contract says `verify: runtime_checked` is checked by reading
the checks its code actually executes, so the frontend lowers them to
`vv.guard`:

| source | emitted |
| --- | --- |
| `if (!P) throw ...` | `vv.guard %P {kind = "entry", failure = "raise"}` |
| `if (P) throw ...` | the same, with the condition complemented (`x < 0` → `x >= 0`) |
| `if (!P) return <rejection>` | `failure = "reject"` (only the `!P` form; `if (Q) return <value>` is ordinary control flow) |
| `if (!P) log(...)` with no `throw`/`return` | `failure = "log"` — it refuses nothing, and the analysis must see that |
| `assert(P)` | `failure = "raise"` on the assertion's condition |
| `assert(P)` under `-DNDEBUG` | nothing is invented: `vv.unsupported` + a located gap |
| a `throw` check immediately before `return` | `kind = "exit"`, reported at the clause's position; `vv.checked_at` keeps the check's own line |

A guard's condition is *the same SSA value* the clause states, because the guard
analysis credits a clause by value identity: pure operations already emitted
(`vv.cmp`, `vv.field`, `vv.int.const`, `arith.andi`/`ori`/`xori`) are reused
within a control-flow scope, so `if (x < 0) throw` produces `x >= 0` and matches
`require x >= 0`. A definedness condition (signed overflow, zero divisor) is
emitted as `vv.require {vv.kind = "domain"}` at the operation and reported as a
premise of the claim, not as a clause a guard must establish.

### Trusted declarations (`unsafe`)

`verify: unsafe_proved` (or `unsafe_bounded_proved`) declares that the developer,
not the tool, vouches for the contract (DESIGN §6.6).  Every `require`/`ensure`
of that function is emitted inside a `vv.trust_scope` carrying the declared
lines, the contract's free text as `reason`, and its audit state:

```mlir
vv.trust_scope attributes {contract = "require amount >= 0; ensure result >= 0",
                           reason = "Legacy pricing depends on a rounding rule …",
                           audit_status = "pending"} {
  vv.ensure %4 result %3 : !vv.int {vv.predicate = "result >= 0"} loc("ledger.cpp":17:12)
  vv.yield loc("ledger.cpp":17:12)
} loc("ledger.cpp":17:12)
```

`audit: approved <digest>` in the same comment sets `audit_status = "approved"`
and `audit_digest`; without it the declaration is `pending`, because a first
declaration is unaudited.  The function keeps `vv.target = "unsafe_proved"`, and
a construct inside it is still an ordinary `vv.unsupported` gap: the declaration
covers the contract, not the analysis.

## The analysed slice

| C++ | shared IR |
| --- | --- |
| `bool` | `i1` |
| `char`/`short`/`int`/`long`/`long long` (signed) | `!vv.int` + a signed-overflow domain obligation |
| `std::string`, `std::string_view`, `llvm::StringRef` | `!vv.string` |
| `a + b` on strings, `std::to_string(n)` | `vv.string.concat`, `vv.string.of_int` |
| `s.empty()` / `s.size()` / `s.length()` | `vv.len %s` compared with 0 / `vv.len %s` |
| `StringRef::str()`, `std::string` → `string_view` | the same value (identity) |
| a struct/class of supported fields, no bases | `!vv.record<...>` (a value: writing a field rebuilds the record) |
| `std::vector<T>` (T modelled) | `!vv.seq<T>` — `.empty()`/`.size()` → `vv.len`, `.push_back`/`.emplace_back` → `vv.seq.append` + rebind |
| `for (T x : seq)` with one carried value and no early exit | `vv.fold` (the body is the fold region; branches inside become `scf.if` yielding the accumulator) |
| `for (T x : seq) { if (P(x)) { <effects>; return R; } }` (search loop) | `%found = vv.any %seq {binder} { P }` then `cf.cond_br %found`: the exit statements (writes and the `return`) are on the found edge only, and the path that finds nothing continues after the loop unchanged |
| `T x;` on a record type | built from its default member initialisers (vector → `vv.seq.empty`, string → `""`), then from the fields assigned; a field read before either is a gap |
| `const T &` / `T &&` parameter of a modelled type | passed as the value (the callee cannot write through it); a non-const `T &` stays a gap |
| `bool` in an arithmetic/comparison context | `arith.select` onto `!vv.int` (C++ promotes `bool` to `int`) |
| `enum` | `!vv.int` (its enumerators are constants) |
| `+ - * / %`, comparisons, `&&`, `||`, `!`, `?:`, `=`/`+=`/… | `vv.add/sub/mul/div/rem`, `vv.cmp` with keyword predicates, `scf.if` for value joins |
| `if`/`return` | `cf.cond_br`/`cf.br` with joined variables as block arguments |
| `a && b` / `a \|\| b` | `scf.if`: `a ? b : false` / `a ? true : b` — the constant sits on the side where the source stops evaluating |
| `a ? b : c` | `scf.if` with `b` in the then-region and `c` in the else-region |
| `!x` | `arith.xori %x, true` (over any boolean, including a chain result) |
| `switch` over an integral or enum value | one comparison per label, one block per label group, `break` → the join, no `break` → the next group (C++ fall-through) |
| `llvm_unreachable`/`__builtin_unreachable` | `vv.assume` "this path is unreachable" + a stated place-holder, recorded as an assumption |
| calls to analysed functions | `vv.call`, with the callee lowered in the same module |
| field read / construction | `vv.field` / `vv.construct` |
| anything else | `vv.unsupported` + a recorded gap |

Signed overflow is never assumed away: `a + b` emits the condition under which
the mathematical result equals the machine result as a `vv.require` with
`{vv.kind = "domain"}` at the addition's location, and the same clause is
appended to the function's `vv.domain` attribute (which the driver reports as
the claim's scope). Division and remainder additionally require a non-zero
divisor and reject `INT_MIN / -1`. Multiplication's overflow domain is not
expressible yet and is recorded as a gap rather than assumed; see "Deferred".

Anything outside the slice — pointers and references, floating point,
inheritance, loops, `switch`, exceptions, lambdas, calls through a function
pointer, calls to functions whose definition is not visible or that live in a
system header — becomes `vv.unsupported` with its own location plus a gap on
stderr. A gap taints the claims whose prefix runs through it; it never makes the
module invalid.

## Tests

`tests/cpp/checks.py` runs the acceptance cases (withdraw, composition,
unsupported, overflow, contracts, fallback), runs `veryveri-opt` on every module
it produces, and asserts on the module text and on veryveri-opt's output:

```console
$ ctest -R vv-cpp --output-on-failure
```

## Deferred

* Signed-overflow domain of multiplication (`a * b` is a gap, not an
  assumption); `%` and `/` cover only the zero-divisor and `INT_MIN / -1`
  corners.
* Pointer, reference, floating-point, inheritance and template modelling.
* Loops (a `for`/`while` becomes one gap; there is no loop-invariant
  representation yet).
* `std::map` and the other standard containers stay opaque; `std::vector` is
  modelled but only as a value, so a vector reachable through a reference or
  pointer is a gap for `push_back`.
* A range-based `for` becomes a fold only when it carries one value and never
  leaves early, and a search loop (`vv.any`) only when its continuing path writes
  nothing, its exit condition is pure, and its exit branch does not use the loop
  element; every other shape is a located gap whose reason says which of those
  it is (a write on the continuing path is named with its location); a loop with `break`/`continue`/`return`/a mutable member call is
  a located gap (`gate()`'s `trustedScopes` loop with its early `return`).
* String *formatting* (`printf`-style, `ostream <<`, `std::format`) is a located
  gap; concatenation, `std::to_string` and views are modelled as values.
* Default member initialisers: `GateInput input;` on a struct such as
  `core/evidence/Evidence.h` needs them, plus an empty-sequence value.
* A callee whose definition is in another translation unit is lowered when that
  translation unit is also passed as `--source`; otherwise the call is opaque.
* Side-effect/purity classification (DESIGN §5.3) and `modifies` clauses.
* Contract clauses are treated as mathematical statements: their arithmetic does
  not emit overflow obligations, only the analysed body does.

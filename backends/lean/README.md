# `backends/lean` — VeryVeri Lean 4 logic backend

`veryveri-lean` implements `check(task)` for logic tasks: it takes one `.mlir`
module in the `vv` dialect and one task JSON (`core/verification/Task.h`),
locates the `vv.ensure` whose source location is the task origin, translates
its dependency slice to Lean 4, runs the pinned Lean kernel, and writes a
`veryveri.result` JSON (`core/verification/Result.h`) plus the generated proof
as an artifact.

## Invocation

The backend boundary is the one the core driver uses:

```
veryveri-lean <task.json> <module.mlir> <result.json>
```

Task references are matched against source locations: `logic.predicate` is
`ensure@<line>` or `ensure@<line>:<column>` and entry conditions are
`require@<line>` / `require@<line>:<column>`; a column, when present, must match
exactly. `limits.timeoutMs` is a budget for the whole task: the proof, the
conditional re-check and the counterexample check share one deadline.

Options: `--lean <path>` (default: `lean` on `PATH`), `--workdir <dir>`
(default: the directory of `<result.json>`), `--prelude <Semantics.lean>`,
`--print-lean <file>` (write the generated file where a human can read it),
`--diagnose-log <log>` (classify a captured Lean log; used by the gate tests).

A result is always written, even for `tool_error`; the process exits 0 whenever
it produced a result. A non-zero exit means the checker itself failed and the
core reports that as a tool error, never as a program conclusion.

## What the result means

| kernel/search outcome | `kind` | `level` |
| --- | --- | --- |
| kernel accepted the claim theorem, every definedness obligation accepted, no diagnostic in the file, only allowed axioms | `proved` | `proved` |
| kernel accepted the claim theorem only under unproved definedness obligations (conditional conclusion) | `unknown` | `none` |
| kernel accepted the concrete negated instance `bounds ∧ conditions ∧ obligations ∧ ¬claim` | `violated` | `none` |
| a translation gap in the dependency slice | `unknown` | `none` |
| kernel rejected the theorem and no counterexample was found | `unknown` / `incomplete` | `none` |
| task/module mismatch, unreadable prelude, generated file does not compile | `tool_error` | `none` |

Allowed axioms are `propext`, `Quot.sound`, `Classical.choice`. `sorryAx`, any
other axiom, any `error:` diagnostic, and any timeout make `proved` impossible.
The axiom set is read from `#print axioms <theorem>` in the same run.

## Translation

Types:

| shared IR | Lean |
| --- | --- |
| `!vv.int` | `Int` (mathematical, unbounded) |
| `i1` | `Bool` |
| `iN`, N > 1 | `Int` + an explicit width range `[lo, hi]` for the parameter and a range obligation for every arithmetic result |
| `!vv.string` | `String` |
| `!vv.record<...>` | a generated Lean `structure VvRec_<hash>` with `DecidableEq` |
| `!vv.snapshot<T>` | `T` (the pure value slice has no mutable aliasing) |

Operations:

| operation | translation |
| --- | --- |
| `vv.int.const`, `vv.string.const` | literal |
| `vv.add` / `vv.sub` / `vv.mul` | `+` / `-` / `*` |
| `vv.div` / `vv.rem` | `Int.ediv` / `Int.emod` + a nonzero-divisor obligation at the operation's location |
| `vv.cmp` | the `Int`/`String`/`Bool`/record comparison; `eq`/`ne` on any modelled type, ordered predicates on integers |
| `vv.snapshot` / `vv.old` | the captured value |
| `vv.field` / `vv.construct` | structure projection / construction |
| `vv.call`, `func.call` | the callee's body is inlined recursively (a checked per-function theorem is not published by the core yet) |
| `cf.cond_br` / `cf.br`, block arguments | callee CFGs are walked path by path (block arguments become the incoming values, a join becomes nested `if`s); a claim *inside* a CFG block is analysed on the path that reaches it, with each branch condition (or its negation) as a hypothesis, and a join before the observation merges block arguments into `if cond then value else value` |
| `scf.if` | `if-then-else` when its value is used; an `ensure` *inside* a branch is its own claim whose hypotheses include that branch's condition (or its negation) |
| `func.return` without a value | void exit; the claim ends at the observation point, and a void function gets no value definition |
| `!vv.seq<T>` and `vv.seq.empty` / `vv.seq.append` / `vv.len` / `vv.fold` | a Lean `List T`; `[]`, `xs ++ [x]`, `(xs.length : Int)`, and `List.foldl (fun acc element => body) init xs` for a left fold (the body may use `scf.if`, `vv.cmp`, `vv.call`). Folds over concrete lists compute by the `List.foldl` / `List.*_append` / `List.length_*` simp lemmas; a fold over a symbolic list is left as-is (no induction), so such a claim stays `unknown` |
| constant substitution in inlined callees | a path condition is folded whenever it is **closed**: it reads no parameter and no fold binder, only literals, `vv.construct` of them, `vv.field` of those, arithmetic and comparisons over them, and `List.foldl` over a closed sequence. A closed edge that evaluates to false is not a path, so it costs no path budget and contributes no gap. A condition that still reads an input is explored and its gap reported. A `vv.fold` over a literally empty sequence is its initial value, so its body is never compiled |
| `vv.index`, `vv.quantify`, `vv.range` | `vv.index` is `(xs.getD (Int.toNat i) default)` with an in-bounds definedness obligation `0 ≤ i ∧ i < xs.length` at the operation (a concrete out-of-bounds index is reported with the index value, never clamped); `vv.quantify` is `List.all` / `List.any` over the body, compiled like a fold body; a `vv.range` with closed bounds is expanded to a list literal (obligation `0 ≤ lo ≤ hi`), and a symbolic range is an explicit gap that still reports the same bound obligation |
| integer literals | every literal is ascribed `: Int` (`(0 : Int)`). A fully closed arithmetic expression in a claim definition has no expected type, and Lean would otherwise elaborate it at `Nat`, where `0 - 1 = 0`; the ascription is what keeps a closed subtraction Int subtraction |
| no normal exit (§12 row 5) | when a rejecting `vv.guard` on the path to a normal-return clause has a closed false condition (or the path is marked by `vv.assume %false`), the backend proves `∀ params, ¬ cond` in the kernel and reports the clause **violated** with "no normal exit exists", located at the guard. A symbolic guard condition is never refuted by search: it becomes a hypothesis, and the clause is only `proved` when a concrete input satisfies it, otherwise `unknown` ("the normal-return path is reachable" is the remaining obligation). Budget limits yield `incomplete`, never `violated` |
| published summaries (`logic.theorems`) | a hint names a function the claim calls and a contract the core already accepted. At `vv.call @B`, the backend prefers the summary: the callee's `vv.require` clauses (parameters replaced by the call's arguments) must each follow from the path conditions established so far — a premise is accepted when its Prop is one of them or is closed-true — and the callee's `vv.ensure` clauses become hypotheses about a fresh parameter standing for the result. The body is not compiled, so an unmodelled callee is still decided. Without a hint, or when a premise is not established (or the module's clause reads internal values), the call is inlined instead, which is also how a premise is discharged. The report names the route: `proof.premises` carries `used theorem <claim id>` or `inlined @B`, and `scope` carries `route: …`. The summary's result is bound from the ensure's `result` operand: a returned parameter makes the call's result that argument, an internal value gets a fresh parameter `vv_res_N`. A premise is always the module's `vv.require` substituted with the call's arguments (a hint's empty `precondition` text changes nothing), and it never mentions the result parameter. A hint for a function the claim does not call, or one whose text disagrees with the module's clause, is ignored and the reason is reported in `assumptions` |
| path feasibility | a `cf.cond_br` edge in an inlined callee is not a path when its condition is closed-false, or when it is the syntactic complement of a condition established on the path taken to it (an entry clause, a caller `require`/`assume`, a guard condition, or a `scf.if`/`cf.cond_br` edge the walk actually followed). Established conditions are recomputed per block from the path, so an edge the walk merely explores on another branch never refutes anything. A refuted edge costs no path budget and its gap is not reported; an edge the hypotheses do not refute keeps its gap |
| record structures | every `structure` a generated declaration mentions is emitted, in dependency order: those of the claim's own parameters and slice, of every function definition, and of the summary scratch compiler. A record type that appears only in a callee's signature still gets its declaration |
| `vv.any` | `((xs).any (fun x => decide (P x))) = true`, with the body compiled with the element as a parameter like a fold body; a definedness obligation inside the body is a located gap. Over a literally empty sequence it is the literal `false`, so a branch on it folds and its exit edge is refuted at no path-budget cost and with no gap. The binder is named by nesting depth, so two equal `vv.any` render identically, and `x xor true` is compiled as the complement of x, so a `require` stated as a complement refutes the edge of the atom it complements. Prelude lemmas, proved once in Semantics.lean: `vv_any_nil`, `vv_any_singleton`, `vv_any_append`, `vv_any_eq_false_iff` |
| inductive fold route | when the claim theorem is rejected and the claim mentions a fold result, the claim abstracted over that result is the candidate invariant (a check, not a synthesis). `h0` (`<claim>_ind_base`) and `hstep` (`<claim>_ind_step`) are emitted as theorems and `vv_foldl_preserves` (prelude, proved once) closes the claim. Only kernel acceptance of the whole file gives `proved`, and `proof.premises` then carries `inductive over <binder>`. If a theorem is not accepted the claim stays `unknown` with a located gap `the claim is not inductive for this fold`; a failed step alone never yields `violated`, which still needs a kernel-checked witness. Limits: only the first fold whose result the claim mentions is tried, conjuncts are not split, and claims with guard conditions or rejection exits do not use this route. Fold and quantify closedness now also checks the body, so a body that reads a parameter is no longer treated as a constant |
| conservative summaries | a construct the frontend could not lower (a range-`for` that is not a fold, an unmodelled callee) is a located gap. It blocks only claims whose feasible path executes it: a claim whose observation is reached without that path — because the edge is refuted by the entry conditions, or because the slice does not read its result — is not blocked and no gap is reported |
| infeasible-branch gaps | a gap only blocks a claim on a path that can reach the observation. Inside an inlined callee a `cf.cond_br` edge whose condition constant-folds to false is not a path, so a gap behind it is not reported; an edge that is not refuted keeps its gap and the claim names it |
| `vv.ensure {on = "reject"}` | a claim on a rejection path: the prefix is compiled up to the observation like any ensure. A `vv.guard {failure = "reject"}` on the path adds its negated condition as a hypothesis, and a preceding `vv.observe {kind = "reject"}` also marks the path as rejecting. With neither, the result is an explicit located gap (`no rejection path reaches this observation`), never a proof. A kernel acceptance additionally needs a concrete input that satisfies the path hypotheses, so a rejection clause is never proved vacuously (`the rejection path is unreachable` is reported as `unknown`) |
| per-path findings (`paths`) | a claim reached through an inlined callee with several `cf.cond_br` returns is also checked path by path: each path is its own model (its edge conditions are hypotheses, in the order met) and its own kernel run, giving one finding per path with description, verdict, conditions and the callee chain (outermost first, e.g. A, B, C). The claim-level result is capped by the weakest path: proved only if every path is proved, violated when some path has a kernel-checked witness, unknown otherwise. A claim with a single path leaves `paths` empty. Cases: `composition-paths-proved.mlir`, `composition-paths-wrong.mlir`, `composition-paths-unknown.mlir` |
| `vv.guard` | `failure = "log"` refuses nothing and is skipped; on the path to a normal-return observation the guard's condition is a hypothesis |
| `vv.require {on_reject}` | not a hypothesis of a rejection claim (its falsity is what forbids normal return). On a normal-return claim it is a checked obligation, not an assumption: the kernel must prove it from the path hypotheses and entry conditions. When it holds, the condition is written into `proof.premises` and `scope` (`on_reject contract at <loc>`). When it can be false on the path, the backend searches for an input that satisfies the path hypotheses and falsifies it; if the kernel accepts that concrete instance the result is `violated`, located at the require (`normal return violates the on_reject require`), otherwise `unknown` with the obligation located at the require. A rejection clause whose path hypotheses contradict each other is `unknown` (`the rejection path is unreachable`), never `proved`; `reject-vacuous.mlir` covers it |
| `arith.addi/subi/muli` | machine arithmetic + a no-overflow obligation at the operation |
| `arith.divsi/remsi` | `Int.tdiv` / `Int.tmod` (C/C++ truncation) + nonzero-divisor and no-overflow obligations |
| `arith.cmpi`, `arith.select`, `arith.andi/ori/xori`, `arith.extsi/trunci` | comparisons, ite, boolean connectives, width obligations |
| `vv.require` | entry-condition hypothesis (or, inside an inlined callee, a call-site obligation) |
| `vv.assume` | hypothesis; `vv.assume %false` (the source's `llvm_unreachable` marker) excludes that path instead of assuming it |
| `vv.trust_scope` | recorded as `trusted_scopes`; its body has no values and cannot feed a claim |

The slice is the dependency cone of the observation predicate, its `result`
operand, the enclosing branch conditions and the entry conditions. An unmodelled operation earlier in the
execution prefix does not poison a claim that does not read it — the
`slice-isolation` test is the design's acceptance example.

Explicit gaps (each carries the original operation's source location): any
other operation, any other type, containers (`vv.seq/set/map/option`,
`vv.len/index/range/quantify`), floats, `vv.opaque_call`, `vv.unsupported`,
non-`cf` control flow (loops and back edges are recognized and refused; a
callee with more than 128 paths or an exhausted path budget is refused),
recursive calls, calls to functions without a body, multiple results/returns,
observations on `on = "exit"` (a clause that must hold on every exit; split it into a return clause and a reject clause), a normal-return observation that lies on a rejection path, several rejecting guards before one observation, and free-form
textual predicates (the backend refuses to substitute a different predicate).
When a callee cannot be inlined the gap is reported at the call site **and** at
the callee's own body location, so the report names the production construct.

## Proof generation

For each claim the backend emits:

* `def vv_def_<fn>` for the analysed functions (artifact; used for readability);
* `def vv_cond_<k>_<fn>` for each entry condition;
* `def vv_claim_<fn>` for the observed predicate;
* `def vv_obl_<n>` and `theorem vv_obl_<n>_holds` for each definedness
  obligation (division by zero, signed overflow), each commented with its
  source location;
* `theorem vv_claim_<fn>_holds : ∀ params, bounds → conditions → obligations → claim`,
  proved with a bounded tactic battery (`simp`/`omega`/`decide`/`trivial`/`split`);
* `#print axioms` for every theorem.

If an obligation theorem fails while the claim theorem is accepted, the claim is
a *conditional* conclusion: the result is `unknown`, `proof.premises` lists the
assumed conditions, and every remaining obligation is reported with its source
location and, when the search finds one, a concrete boundary witness (this is
the `x = INT_MAX` case of the §12 acceptance case).

Counterexamples are searched in a bounded enumeration over the declared input
domain using a concrete evaluator built from the same `Term` tree as the Lean
definitions. A candidate is only reported as `violated` after Lean accepts the
concrete theorem `bounds ∧ conditions ∧ obligations ∧ ¬ claim`, so a
disagreement between the evaluator and the translation surfaces as `unknown`,
never as a false counterexample.

## Build

The top-level `CMakeLists.txt` does not add this directory yet. Either wire it
with `add_subdirectory(backends/lean)`, or build the standalone tree:

```
cmake -S backends/lean -B build-lean -G Ninja \
  -DMLIR_DIR=/data/toolchain/llvm/lib/cmake/mlir \
  -DLLVM_DIR=/data/toolchain/llvm/lib/cmake/llvm
ninja -C build-lean -j 16
```

`-DVERYVERI_BUILD_CORE_TOOLS=ON` additionally builds `veryveri-verify` /
`veryveri-opt` so the real end-to-end path can be exercised.

Tests:

```
python3 tests/lean/run_cases.py --tool build-lean/veryveri-lean
```

or `ctest -R vv-lean-cases` once the directory is wired.

Pinned checker: Lean 4.36.0 (`/root/.local/bin/lean`).

## Deferred

* An observation point is only followed through `scf.if` regions; other
  region-bearing operations around an `ensure` are reported as a gap.
* Loops and recursion need invariants and induction; today they are explicit
  gaps carrying the loop/callee location.  Straight-line multi-block CFGs
  (`cf.cond_br`/`cf.br`, joins with block arguments, switch returns) are
  covered by path enumeration; a path marked unreachable by `vv.assume %false`
  is excluded.  An observation inside an `scf.if` branch is analysed on the
  path that reaches it, with the branch condition (or its negation) as an
  explicit hypothesis; the four-branch acceptance row is covered by
  `tests/lean/cases/four-branch.mlir` (region form) and
  `tests/lean/cases/cfg-blocks.mlir` (CFG form).
* Containers, maps, strings beyond equality, and floats are gaps.
* `vv.cmp` float predicates, `vv.quantify`, `vv.range`, `vv.index` and `vv.len`
  are gaps.
* Sets, maps, options and `bytes` are not translated. A symbolic `vv.range` is a gap (concrete bounds are expanded; a symbolic half-open range would need an induction over an unknown length). `vv.index` on a map or string is a gap. Refuting a branch condition by the kernel (not just by constant folding) is not attempted.
* Per-path findings enumerate the `cf.cond_br` edges of inlined callees (at most 16 paths); `scf.if` regions inside callees and branches in the claim function itself are merged into the claim, not reported per path.
* Rejection exits are modelled for one rejecting guard (or `vv.observe {kind = "reject"}`) per path. Several rejecting guards before one observation, `on = "exit"` clauses and the state-preservation clauses of DESIGN 4.4 (`ensure ... on reject` over `old(...)` of mutated state) are explicit gaps.
* Free-form predicate expressions in `logic.predicate` are refused; the backend
  uses the `vv.ensure` condition (the core's `ensure@<line>` reference).
* Source-language division rounding: `vv.div`/`vv.rem` are Euclidean
  (`Int.ediv`/`Int.emod`); machine `arith.divsi/remsi` truncate
  (`Int.tdiv`/`Int.tmod`). A frontend that needs Python floor division for a
  machine-typed value must emit a distinct operation.
* Nonlinear arithmetic (no Mathlib `nlinarith`): such claims stay `unknown`.
* Per-function checked theorems and call-site instantiation: `vv.call` is
  inlined; once `core/proofs` publishes a theorem index, the backend should use
  the callee theorem instead of inlining.

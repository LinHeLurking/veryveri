//===- VeryVeriOps.td - VeryVeri operation definitions -----*- tablegen -*-===//

#ifndef VERYVERI_OPS
#define VERYVERI_OPS

include "VeryVeriDialect.td"
include "VeryVeriTypes.td"
include "mlir/IR/OpBase.td"
include "mlir/IR/SymbolInterfaces.td"
include "mlir/Interfaces/CallInterfaces.td"
include "mlir/Interfaces/InferTypeOpInterface.td"
include "mlir/Interfaces/ControlFlowInterfaces.td"
include "mlir/Interfaces/SideEffectInterfaces.td"

//===----------------------------------------------------------------------===//
// Base classes
//===----------------------------------------------------------------------===//

class VeryVeri_Op<string mnemonic, list<Trait> traits = []>
    : Op<VeryVeri_Dialect, mnemonic, traits>;

// Computation in the core IR is pure: it neither reads nor writes state the
// source could observe.  Contract operations carry their own meaning and are
// modelled separately.
class VeryVeri_PureOp<string mnemonic, list<Trait> traits = []>
    : VeryVeri_Op<mnemonic, !listconcat(traits, [Pure])>;

//===----------------------------------------------------------------------===//
// Mathematical integers
//===----------------------------------------------------------------------===//

def VeryVeri_IntConstantOp : VeryVeri_PureOp<"int.const", [ConstantLike]> {
  let summary = "Mathematical integer constant";
  let arguments = (ins StrAttr:$value);
  let results = (outs VeryVeri_IntType:$result);
  let hasCustomAssemblyFormat = 1;
}

class VeryVeri_IntBinaryOp<string mnemonic, string opSummary>
    : VeryVeri_PureOp<mnemonic, [SameOperandsAndResultType]> {
  let summary = opSummary;
  let arguments = (ins VeryVeri_IntType:$lhs, VeryVeri_IntType:$rhs);
  let results = (outs VeryVeri_IntType:$result);
  let assemblyFormat = "$lhs `,` $rhs attr-dict `:` type($result)";
}

def VeryVeri_AddOp : VeryVeri_IntBinaryOp<"add", "Mathematical integer addition">;
def VeryVeri_SubOp : VeryVeri_IntBinaryOp<"sub", "Mathematical integer subtraction">;
def VeryVeri_MulOp : VeryVeri_IntBinaryOp<"mul", "Mathematical integer multiplication">;

def VeryVeri_DivOp : VeryVeri_IntBinaryOp<"div",
    "Integer division; requires a nonzero divisor"> {
  let description = [{
    Division of mathematical integers.  The divisor must be nonzero; the
    analyser turns that into a domain obligation at the division's source
    location instead of promoting it to a caller responsibility.
  }];
}

def VeryVeri_RemOp : VeryVeri_IntBinaryOp<"rem",
    "Integer remainder; requires a nonzero divisor">;

def VeryVeri_CmpOp : VeryVeri_PureOp<"cmp", [SameTypeOperands]> {
  let summary = "Comparison of two values of the same type";
  let description = [{
    The predicate is written as a keyword, not a number: `eq`, `ne`, `slt`,
    `sle`, `sgt`, `sge` compare mathematical integers (and, for the first two,
    any comparable value); `flt`, `fle`, `fgt`, `fge` compare floats.  Keeping
    the spelling in the IR means both frontends and the Lean backend agree on
    one table instead of inventing an index.
  }];
  let arguments = (ins AnyType:$lhs, AnyType:$rhs, StrAttr:$predicate);
  let results = (outs I1:$result);
  let assemblyFormat = "$lhs `,` $rhs attr-dict `:` type($lhs) `,` type($rhs)";
  let hasVerifier = 1;
}

//===----------------------------------------------------------------------===//
// Strings, records and containers
//===----------------------------------------------------------------------===//

def VeryVeri_StringConstantOp : VeryVeri_PureOp<"string.const", [ConstantLike]> {
  let summary = "String literal";
  let arguments = (ins StrAttr:$value);
  let results = (outs VeryVeri_StringType:$result);
  let assemblyFormat = "$value attr-dict";
}

def VeryVeri_StringConcatOp : VeryVeri_PureOp<"string.concat"> {
  let summary = "Two strings joined in order";
  let description = [{
    `std::string a + b` and a Python `a + b` on strings both mean this.  A
    concatenation is a value; the frontends rebind the variable.  Building a
    message this way is ordinary arithmetic on strings, not an opaque effect,
    so a claim that only needs to know the message is built can still be
    decided.
  }];
  let arguments = (ins AnyType:$lhs, AnyType:$rhs);
  let results = (outs AnyType:$result);
  let assemblyFormat = "$lhs `,` $rhs attr-dict `:` type($lhs) `,` type($rhs) `->` type($result)";
  let hasVerifier = 1;
}

def VeryVeri_StringOfIntOp : VeryVeri_PureOp<"string.of_int"> {
  let summary = "Decimal rendering of an integer";
  let description = [{
    `std::to_string(n)` and Python `str(n)`.  The rendering is decimal with a
    leading minus for negative values, which is what both languages do; a
    frontend that cannot guarantee that spelling reports a gap instead.
  }];
  let arguments = (ins VeryVeri_IntType:$value);
  let results = (outs AnyType:$result);
  let assemblyFormat = "$value attr-dict `:` type($value) `->` type($result)";
  let hasVerifier = 1;
}

def VeryVeri_FieldOp : VeryVeri_PureOp<"field"> {
  let summary = "Read a record field";
  let arguments = (ins AnyType:$record, StrAttr:$field);
  let results = (outs AnyType:$result);
  let assemblyFormat = "$record attr-dict `:` type($record) `->` type($result)";
  let hasVerifier = 1;
}

def VeryVeri_ConstructOp : VeryVeri_PureOp<"construct"> {
  let summary = "Build a record value";
  let arguments = (ins Variadic<AnyType>:$values, StrArrayAttr:$fields);
  let results = (outs AnyType:$result);
  let assemblyFormat = "`(` $values `)` attr-dict `:` functional-type($values, $result)";
  let hasVerifier = 1;
}

def VeryVeri_LenOp : VeryVeri_PureOp<"len"> {
  let summary = "Number of elements of a sequence, set, map or string";
  let arguments = (ins AnyType:$value);
  let results = (outs VeryVeri_IntType:$result);
  let assemblyFormat = "$value attr-dict `:` type($value)";
  let hasVerifier = 1;
}

def VeryVeri_IndexOp : VeryVeri_PureOp<"index"> {
  let summary = "Read an element of a sequence or a value of a map";
  let arguments = (ins AnyType:$container, AnyType:$index);
  let results = (outs AnyType:$result);
  let assemblyFormat = "$container `,` $index attr-dict `:` type($container) `,` type($index) `->` type($result)";
  let hasVerifier = 1;
}

def VeryVeri_RangeOp : VeryVeri_PureOp<"range"> {
  let summary = "Half-open integer range";
  let arguments = (ins VeryVeri_IntType:$lower, VeryVeri_IntType:$upper);
  let results = (outs AnyType:$result);
  let assemblyFormat = "$lower `,` $upper attr-dict `:` type($lower) `,` type($upper) `->` type($result)";
  let hasVerifier = 1;
}

def VeryVeri_QuantifyOp : VeryVeri_Op<"quantify", [
    RecursiveMemoryEffects, SingleBlockImplicitTerminator<"YieldOp">]> {
  let summary = "`all`/`any` over the elements of a sequence or set";
  let description = [{
    Short-circuiting quantification over a finite collection.  `kind` is
    `all` or `any`; `binder` names the element in the source, which keeps
    diagnostics and generated counterexamples readable.  The body yields one
    boolean per element.
  }];
  let arguments = (ins AnyType:$sequence, StrAttr:$kind, StrAttr:$binder);
  let results = (outs I1:$result);
  let regions = (region SizedRegion<1>:$body);
  let hasCustomAssemblyFormat = 1;
  let hasVerifier = 1;
}

def VeryVeri_SeqEmptyOp : VeryVeri_PureOp<"seq.empty"> {
  let summary = "The empty sequence of an element type";
  let description = [{
    A default-constructed `std::vector<T>` and a Python `[]` both start here.
    The element type comes from the result type, so an empty sequence is never
    untyped.
  }];
  let results = (outs AnyType:$result);
  let assemblyFormat = "attr-dict `:` type($result)";
  let hasVerifier = 1;
}

def VeryVeri_SeqAppendOp : VeryVeri_PureOp<"seq.append", [
    AllTypesMatch<["sequence", "result"]>]> {
  let summary = "A sequence extended by one element at the end";
  let description = [{
    Sequences are values: `push_back` and `list.append` produce a new sequence
    and the frontend rebinds the variable.  Mutation through an alias is not
    expressed by this operation; a frontend that cannot rule it out reports a
    gap instead.
  }];
  let arguments = (ins AnyType:$sequence, AnyType:$element);
  let results = (outs AnyType:$result);
  let assemblyFormat = "$sequence `,` $element attr-dict `:` type($sequence) `,` type($element)";
  let hasVerifier = 1;
}

def VeryVeri_FoldOp : VeryVeri_Op<"fold", [
    RecursiveMemoryEffects, SingleBlockImplicitTerminator<"YieldOp">]> {
  let summary = "Left fold of a finite sequence with one accumulator";
  let description = [{
    The body runs once per element, in order, and yields the next accumulator.
    This is the meaning of a `for element in sequence` loop whose only carried
    state is one value and which does not leave the loop early.  It is a total
    operation on a finite sequence, so it needs no loop invariant: a backend
    models it by recursion on the sequence.  A loop with an early exit, several
    carried values or an effect in its body is not a fold and stays a gap.
    `binder` names the element in the source for diagnostics.
  }];
  let arguments = (ins AnyType:$sequence, AnyType:$init, StrAttr:$binder);
  let results = (outs AnyType:$result);
  let regions = (region SizedRegion<1>:$body);
  let hasCustomAssemblyFormat = 1;
  let hasVerifier = 1;
}

def VeryVeri_AnyOp : VeryVeri_Op<"any", [
    RecursiveMemoryEffects, SingleBlockImplicitTerminator<"YieldOp">]> {
  let summary = "Whether some element of a finite sequence satisfies a predicate";
  let description = [{
    The body runs once per element, in order, and yields a boolean; the result
    is true as soon as one element yields true and false when none does, so it
    is false on an empty sequence.  This is the meaning of a
    `for element in sequence` loop that leaves early on a condition and carries
    no state from one iteration to the next: whatever the source does on the
    exit branch belongs to the path that takes it, not to the loop.  It is a
    total operation on a finite sequence, so it needs no loop invariant: a
    backend models it as `List.any`.  A loop that also updates something on a
    path that continues is not a search and stays a gap.  `binder` names the
    element in the source for diagnostics.
  }];
  let arguments = (ins AnyType:$sequence, StrAttr:$binder);
  let results = (outs I1:$result);
  let regions = (region SizedRegion<1>:$body);
  let hasCustomAssemblyFormat = 1;
  let hasVerifier = 1;
}

//===----------------------------------------------------------------------===//
// Contract and observation points
//===----------------------------------------------------------------------===//

def VeryVeri_RequireOp : VeryVeri_Op<"require", [RecursiveMemoryEffects]> {
  let summary = "Precondition of the enclosing verification unit";
  let description = [{
    `vv.require` adds a precondition obligation to callers and, with
    `on_reject`, an independent obligation on the callee: normal return is
    forbidden when the predicate does not hold.  The analyer records the
    clause, its source location and the clause it was derived from; the
    condition itself is a value so that both frontends share one encoding.
  }];
  let arguments = (ins I1:$condition, UnitAttr:$on_reject);
  let assemblyFormat = "$condition attr-dict";
}

def VeryVeri_EnsureOp : VeryVeri_Op<"ensure", [RecursiveMemoryEffects]> {
  let summary = "Postcondition observed at a source location";
  let description = [{
    Each `vv.ensure` is its own verification target whose execution prefix
    ends at this operation.  `on` selects the exit kind the clause observes:
    `return` (normal return, the default), `reject` (an explicit refusal) or
    `exit` (any exit).
  }];
  let arguments = (ins I1:$condition, Optional<AnyType>:$result,
                   DefaultValuedAttr<StrAttr, "\"return\"">:$on);
  let assemblyFormat = "$condition (`result` $result^ `:` type($result))? attr-dict";
  let hasVerifier = 1;
}

def VeryVeri_SnapshotOp : VeryVeri_PureOp<"snapshot"> {
  let summary = "Capture the entry-time value of an expression";
  let arguments = (ins AnyType:$value);
  let results = (outs VeryVeri_SnapshotType:$snapshot);
  let hasCustomAssemblyFormat = 1;
  let hasVerifier = 1;
}

def VeryVeri_OldOp : VeryVeri_PureOp<"old"> {
  let summary = "Read back the value captured by a snapshot";
  let arguments = (ins AnyType:$snapshot);
  let results = (outs AnyType:$result);
  let hasCustomAssemblyFormat = 1;
  let hasVerifier = 1;
}

def VeryVeri_GuardOp : VeryVeri_PureOp<"guard"> {
  let summary = "Executed source check that refuses to continue or return";
  let description = [{
    A guard is code, not a declaration: it is the `if (!P) throw`, the `assert P`
    or the `if (!P) return reject` the source actually runs.  `runtime_checked`
    evidence is exactly the static confirmation that such a guard exists, sits
    on every supported path, and implies the clause it is credited for.

    `failure` records what the guard does when the condition does not hold.  A
    guard that only logs does not refuse anything, so it can never be credited;
    recording the behaviour is what lets the analysis say that instead of
    silently accepting an assertion that does not protect anything.
  }];
  let arguments = (ins I1:$condition, StrAttr:$kind, StrAttr:$failure);
  let assemblyFormat = "$condition attr-dict";
  let hasVerifier = 1;
}

def VeryVeri_AssumeOp : VeryVeri_Op<"assume", [RecursiveMemoryEffects]> {
  let summary = "Assumption supplied by a local annotation";
  let arguments = (ins I1:$condition, StrAttr:$reason);
  let assemblyFormat = "$condition attr-dict";
}

def VeryVeri_ObserveOp : VeryVeri_Op<"observe", [RecursiveMemoryEffects]> {
  let summary = "Observation event that orders contract checks";
  let description = [{
    Marks the point where an observable event happens: entry, normal return,
    rejection or a model operation boundary.  Observation order is part of the
    shared IR because both pytest and CTest report against it.
  }];
  let arguments = (ins StrAttr:$kind, Optional<AnyType>:$value);
  let assemblyFormat = "attr-dict (`from` $value^ `:` type($value))?";
}

def VeryVeri_YieldOp : VeryVeri_Op<"yield", [Pure, ReturnLike, Terminator]> {
  let summary = "Yield values out of a veryveri region";
  let arguments = (ins Variadic<AnyType>:$values);
  let assemblyFormat = "($values^ `:` type($values))? attr-dict";
  let builders = [OpBuilder<(ins), [{
    // A region terminator with no yielded values.
  }]>];
}

def VeryVeri_TrustScopeOp : VeryVeri_Op<"trust_scope", [
    RecursiveMemoryEffects, SingleBlockImplicitTerminator<"YieldOp">]> {
  let summary = "Explicit trusted declaration (unsafe)";
  let description = [{
    Declares a trusted scope with its own contract.  The scope is recorded as a
    trust boundary, never as proof: consumers inherit it as an explicit
    assumption and the evidence keeps its source location and audit digest.
  }];
  let arguments = (ins
      StrAttr:$contract,        // what the developer vouches for
      StrAttr:$reason,          // why the boundary exists
      StrAttr:$audit_status,
      OptionalAttr<StrAttr>:$audit_digest);
  let regions = (region SizedRegion<1>:$body);
  let assemblyFormat = "attr-dict-with-keyword $body";
}

//===----------------------------------------------------------------------===//
// Calls
//===----------------------------------------------------------------------===//

def VeryVeri_CallOp : VeryVeri_Op<"call", [
    CallOpInterface, MemoryEffects<[MemRead, MemWrite]>]> {
  let summary = "Call a function whose implementation is in the analysed slice";
  let arguments = (ins FlatSymbolRefAttr:$callee, Variadic<AnyType>:$operands);
  let results = (outs Variadic<AnyType>:$results);
  let extraClassDeclaration = [{
    ::mlir::CallInterfaceCallable getCallableForCallee() {
      return ::mlir::SymbolRefAttr(getCalleeAttr());
    }
    void setCalleeFromCallable(::mlir::CallInterfaceCallable callee) {
      auto symbol = ::llvm::cast<::mlir::SymbolRefAttr>(callee);
      setCalleeAttr(::mlir::FlatSymbolRefAttr::get(symbol.getLeafReference()));
    }
    ::mlir::Operation::operand_range getArgOperands() {
      return getOperands();
    }
    ::mlir::MutableOperandRange getArgOperandsMutable() {
      return getOperandsMutable();
    }
  }];
  let assemblyFormat = "$callee `(` $operands `)` attr-dict `:` functional-type($operands, $results)";
}

def VeryVeri_OpaqueCallOp : VeryVeri_Op<"opaque_call", [MemoryEffects<[MemRead, MemWrite]>]> {
  let summary = "Call whose effects and contract are only partially known";
  let arguments = (ins StrAttr:$symbol, Variadic<AnyType>:$operands,
                   OptionalAttr<StrAttr>:$local_contract);
  let results = (outs Variadic<AnyType>:$results);
  let assemblyFormat = "$symbol `(` $operands `)` attr-dict `:` functional-type($operands, $results)";
}

//===----------------------------------------------------------------------===//
// Finite-state models
//===----------------------------------------------------------------------===//

def VeryVeri_ModelOp : VeryVeri_Op<"model", [
    Symbol, SymbolTable, SingleBlockImplicitTerminator<"YieldOp">,
    IsolatedFromAbove, RecursiveMemoryEffects]> {
  let summary = "A finite-state model built from declared operations";
  let description = [{
    A model names its state schema once and contains the initial state, the
    declared atomic operations, environment actions, invariants and temporal
    goals.  Scheduling semantics are not a per-model choice: the runtime's weak
    fairness is the same for every project, so it is not an attribute here.

    A numeric state value may declare the finite range the model is about:

      vv.model @ledger attributes {bounds = {amount = array<i64: 0, 100>}} : ...

    The entry is the state field name mapped to `[lower, upper]`.  The range a
    checker reports is what it actually explored — the declared range
    intersected with any budget — and an empty intersection, an unknown field
    or a malformed pair is a defect in the model, reported as a gap, never
    silently ignored.
  }];
  let arguments = (ins
      SymbolNameAttr:$sym_name,
      TypeAttr:$stateType
  );
  let regions = (region SizedRegion<1>:$body);
  let assemblyFormat = "$sym_name attr-dict-with-keyword `:` $stateType $body";
  let hasVerifier = 1;
}

def VeryVeri_InitOp : VeryVeri_Op<"init", [
    RecursiveMemoryEffects, SingleBlockImplicitTerminator<"YieldOp">]> {
  let summary = "Initial state of the enclosing model";
  let arguments = (ins);
  let regions = (region SizedRegion<1>:$body);
  let assemblyFormat = "attr-dict-with-keyword $body";
  let hasVerifier = 1;
}

def VeryVeri_OperationOp : VeryVeri_Op<"operation", [Symbol, RecursiveMemoryEffects]> {
  let summary = "Atomic model operation bound to a source function";
  let description = [{
    One call of the source function is one state transition.  The operation
    carries the source symbol so a counterexample can be mapped back to the
    declaration, and the atomicity premise travels with every result derived
    from the model rather than being assumed silently.
  }];
  let arguments = (ins SymbolNameAttr:$sym_name, FlatSymbolRefAttr:$callee,
                   DefaultValuedAttr<StrAttr, "\"operation\"">:$kind);
  let assemblyFormat = "$sym_name `=` $callee attr-dict";
  let hasVerifier = 1;
}

def VeryVeri_EnvActionOp : VeryVeri_Op<"env_action", [Symbol]> {
  let summary = "Environment action the implementation does not perform itself";
  let arguments = (ins SymbolNameAttr:$sym_name, StrAttr:$effect);
  let assemblyFormat = "$sym_name attr-dict `:` $effect";
}

def VeryVeri_InvariantOp : VeryVeri_Op<"invariant", [
    ParentOneOf<["ModelOp"]>, RecursiveMemoryEffects,
    SingleBlockImplicitTerminator<"YieldOp">]> {
  let summary = "State invariant checked in the initial state and after steps";
  let description = [{
    With `on`, the invariant is limited to the listed boundaries of the named
    operation (`transfer[entry,exit]`); without it, the initial state is checked
    too, which is what makes a zero-step violation possible.
  }];
  let arguments = (ins StrAttr:$name, OptionalAttr<StrAttr>:$on);
  let regions = (region SizedRegion<1>:$body);
  let assemblyFormat = "$name attr-dict-with-keyword $body";
  let hasVerifier = 1;
}

def VeryVeri_TemporalOp : VeryVeri_Op<"temporal", [
    ParentOneOf<["ModelOp"]>, RecursiveMemoryEffects,
    SingleBlockImplicitTerminator<"YieldOp">]> {
  let summary = "Temporal goal over a model: always, eventually or leads_to";
  let description = [{
    `always` and `eventually` yield one predicate; `leads_to` yields a source
    and a target predicate.  Fairness is the shared weak-fairness semantics,
    so a goal never carries its own scheduling assumption.
  }];
  let arguments = (ins StrAttr:$name, StrAttr:$kind);
  let regions = (region SizedRegion<1>:$body);
  let assemblyFormat = "$name attr-dict-with-keyword $body";
  let hasVerifier = 1;
}

//===----------------------------------------------------------------------===//
// Gaps
//===----------------------------------------------------------------------===//

def VeryVeri_UnsupportedOp : VeryVeri_Op<"unsupported"> {
  let summary = "Source construct outside the analysed slice";
  let description = [{
    An explicit coverage gap.  A gap is never silently dropped: it is attached
    to the claims whose execution prefix runs through it, and those claims
    report `unknown` unless another path already produced a counterexample.
  }];
  let arguments = (ins StrAttr:$what, Optional<AnyType>:$value);
  let results = (outs Variadic<AnyType>:$results);
  let assemblyFormat = "attr-dict `:` type($results) (`from` $value^ `:` type($value))?";
}

#endif // VERYVERI_OPS

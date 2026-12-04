// Sequence construction and folds keep their element and accumulator types
// consistent; a mismatch is rejected by the verifier, never repaired.
// Each case is its own chunk, because verification stops at the first error.

func.func @empty_needs_a_sequence() -> !vv.int {
  // expected-error@+1 {{produces '!vv.int', expected a sequence}}
  %bad = vv.seq.empty : !vv.int
  return %bad : !vv.int
}

// -----

func.func @append_checks_the_element(%items: !vv.seq<!vv.int>, %name: !vv.string) -> !vv.seq<!vv.int> {
  // expected-error@+1 {{sequence holds '!vv.int', cannot append '!vv.string'}}
  %bad = vv.seq.append %items, %name : !vv.seq<!vv.int>, !vv.string
  return %bad : !vv.seq<!vv.int>
}

// -----

func.func @fold_result_is_the_accumulator(%items: !vv.seq<!vv.int>, %start: !vv.int) -> i1 {
  // expected-error@+1 {{starts from '!vv.int' but produces 'i1'}}
  %bad = vv.fold %items, %start {binder = "item"} : !vv.seq<!vv.int>, !vv.int -> i1 {
  ^bb0(%item: !vv.int, %acc: !vv.int):
    vv.yield %acc : !vv.int
  }
  return %bad : i1
}

// -----

func.func @fold_yields_the_accumulator(%items: !vv.seq<!vv.int>, %start: !vv.int) -> !vv.int {
  // expected-error@+1 {{expects the body to yield the next accumulator of type '!vv.int'}}
  %bad = vv.fold %items, %start {binder = "item"} : !vv.seq<!vv.int>, !vv.int -> !vv.int {
  ^bb0(%item: !vv.int, %acc: !vv.int):
    %flag = vv.cmp %item, %acc {predicate = "slt"} : !vv.int, !vv.int
    vv.yield %flag : i1
  }
  return %bad : !vv.int
}

// -----

func.func @any_yields_a_boolean(%items: !vv.seq<!vv.int>) -> i1 {
  // expected-error@+1 {{expects the body to yield one i1 saying whether the element satisfies the predicate}}
  %bad = vv.any %items {binder = "item"} : !vv.seq<!vv.int> {
  ^bb0(%item: !vv.int):
    vv.yield %item : !vv.int
  }
  return %bad : i1
}

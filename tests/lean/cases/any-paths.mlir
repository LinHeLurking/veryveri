// vv.any over a symbolic list.  The exit edge of a branch on its result is a
// path whose condition is `any P xs = true`; the other edge is its complement.
func.func @search(%items: !vv.seq<!vv.int>, %d: !vv.int) -> !vv.record<found: i1, value: !vv.int> {
  %zero = vv.int.const 0
  %found = vv.any %items {binder = "item"} : !vv.seq<!vv.int> {
  ^bb0(%item: !vv.int):
    %neg = vv.cmp %item, %zero {predicate = "slt"} : !vv.int, !vv.int
    vv.yield %neg : i1
  }
  cf.cond_br %found, ^hit, ^miss loc("any.c":6:3)
^hit:
  %t = arith.constant true
  %r1 = vv.construct(%t, %d) {fields = ["found", "value"]} : (i1, !vv.int) -> !vv.record<found: i1, value: !vv.int> loc("any.c":8:10)
  return %r1 : !vv.record<found: i1, value: !vv.int> loc("any.c":8:3)
^miss:
  %f = arith.constant false
  %r2 = vv.construct(%f, %d) {fields = ["found", "value"]} : (i1, !vv.int) -> !vv.record<found: i1, value: !vv.int> loc("any.c":10:10)
  return %r2 : !vv.record<found: i1, value: !vv.int> loc("any.c":10:3)
}
// The exit path hides an unmodelled call; the continuing path returns d.
func.func @search2(%items: !vv.seq<!vv.int>, %d: !vv.int) -> !vv.int {
  %zero = vv.int.const 0
  %found = vv.any %items {binder = "item"} : !vv.seq<!vv.int> {
  ^bb0(%item: !vv.int):
    %neg = vv.cmp %item, %zero {predicate = "slt"} : !vv.int, !vv.int
    vv.yield %neg : i1
  }
  cf.cond_br %found, ^hit, ^miss loc("any.c":16:3)
^hit:
  %o = vv.opaque_call "native.risky"(%d) : (!vv.int) -> !vv.int loc("any.c":18:10)
  return %o : !vv.int loc("any.c":18:3)
^miss:
  return %d : !vv.int loc("any.c":20:3)
}
// (b) The path takes the exit edge: the caller requires the search to succeed.
func.func @any_exit(%items: !vv.seq<!vv.int>, %d: !vv.int) {
  %zero = vv.int.const 0
  %found = vv.any %items {binder = "item"} : !vv.seq<!vv.int> {
  ^bb0(%item: !vv.int):
    %neg = vv.cmp %item, %zero {predicate = "slt"} : !vv.int, !vv.int
    vv.yield %neg : i1
  }
  vv.require %found {vv.reason = "some item is negative"} loc("any.c":30:3)
  %r = vv.call @search(%items, %d) : (!vv.seq<!vv.int>, !vv.int) -> !vv.record<found: i1, value: !vv.int> loc("any.c":31:8)
  %f = vv.field %r {field = "found"} : !vv.record<found: i1, value: !vv.int> -> i1 loc("any.c":32:10)
  vv.ensure %f loc("any.c":32:3)
  return
}
// (c) The continuing path: the caller requires the complement, which refutes
// the exit edge and the unmodelled call behind it.
func.func @any_continue(%items: !vv.seq<!vv.int>, %d: !vv.int) {
  %zero = vv.int.const 0
  %found = vv.any %items {binder = "item"} : !vv.seq<!vv.int> {
  ^bb0(%item: !vv.int):
    %neg = vv.cmp %item, %zero {predicate = "slt"} : !vv.int, !vv.int
    vv.yield %neg : i1
  }
  %t = arith.constant true
  %none = arith.xori %found, %t : i1
  vv.require %none {vv.reason = "no item is negative"} loc("any.c":40:3)
  %r = vv.call @search2(%items, %d) : (!vv.seq<!vv.int>, !vv.int) -> !vv.int loc("any.c":41:8)
  %same = vv.cmp %r, %d {predicate = "eq"} : !vv.int, !vv.int loc("any.c":42:10)
  vv.ensure %same result %r : !vv.int loc("any.c":42:3)
  return
}
// (d) No require: the exit edge is feasible, so its gap blocks the claim.
func.func @any_open(%items: !vv.seq<!vv.int>, %d: !vv.int) {
  %r = vv.call @search2(%items, %d) : (!vv.seq<!vv.int>, !vv.int) -> !vv.int loc("any.c":51:8)
  %same = vv.cmp %r, %d {predicate = "eq"} : !vv.int, !vv.int loc("any.c":52:10)
  vv.ensure %same result %r : !vv.int loc("any.c":52:3)
  return
}

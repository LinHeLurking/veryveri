// (a) vv.any over a literally empty sequence is false: the exit edge of the
// branch on its result is refuted by constant folding, so the unmodelled call
// behind it is not a gap and the edge costs no path budget.
func.func @search(%items: !vv.seq<!vv.int>, %d: !vv.int) -> !vv.int {
  %zero = vv.int.const 0
  %found = vv.any %items {binder = "item"} : !vv.seq<!vv.int> {
  ^bb0(%item: !vv.int):
    %neg = vv.cmp %item, %zero {predicate = "slt"} : !vv.int, !vv.int
    vv.yield %neg : i1
  }
  cf.cond_br %found, ^bad, ^ok loc("any.c":8:3)
^bad:
  %o = vv.opaque_call "native.risky"(%d) : (!vv.int) -> !vv.int loc("any.c":10:10)
  return %o : !vv.int loc("any.c":10:3)
^ok:
  return %d : !vv.int loc("any.c":12:3)
}
func.func @any_empty(%d: !vv.int) {
  %none = vv.seq.empty : !vv.seq<!vv.int>
  %r = vv.call @search(%none, %d) : (!vv.seq<!vv.int>, !vv.int) -> !vv.int loc("any.c":17:8)
  %same = vv.cmp %r, %d {predicate = "eq"} : !vv.int, !vv.int loc("any.c":18:10)
  vv.ensure %same result %r : !vv.int loc("any.c":18:3)
  return
}

// (d) Fold over `vv.range 0, 3` computing the sum: 0 + 1 + 2 = 3.
func.func @sum_range() {
  %lo = vv.int.const 0
  %hi = vv.int.const 3
  %r = vv.range %lo, %hi : !vv.int, !vv.int -> !vv.seq<!vv.int> loc("rng.c":4:10)
  %init = vv.int.const 0
  %sum = vv.fold %r, %init {binder = "n"} : !vv.seq<!vv.int>, !vv.int -> !vv.int {
  ^bb0(%n: !vv.int, %acc: !vv.int):
    %next = vv.add %acc, %n : !vv.int
    vv.yield %next : !vv.int
  }
  %three = vv.int.const 3
  %ok = vv.cmp %sum, %three {predicate = "eq"} : !vv.int, !vv.int loc("rng.c":11:10)
  vv.ensure %ok result %sum : !vv.int loc("rng.c":11:3)
  return
}

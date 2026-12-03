// (f) Same callee, but the argument is a symbolic parameter: the branch
// condition x < 0 cannot be refuted, so the gap is reachable and the claim
// stays unknown, naming the unmodelled call.
func.func @pick(%x: !vv.int) -> !vv.int {
  %z = vv.int.const 0 loc("gap.c":3:12)
  %neg = vv.cmp %x, %z {predicate = "slt"} : !vv.int, !vv.int loc("gap.c":3:10)
  cf.cond_br %neg, ^bad, ^ok loc("gap.c":3:3)
^bad:
  %o = vv.opaque_call "native.risky"(%x) : (!vv.int) -> !vv.int loc("gap.c":5:10)
  return %o : !vv.int loc("gap.c":5:3)
^ok:
  return %x : !vv.int loc("gap.c":7:3)
}
func.func @unrefuted(%x: !vv.int) {
  %r = vv.call @pick(%x) : (!vv.int) -> !vv.int loc("gap.c":11:8)
  %same = vv.cmp %r, %x {predicate = "eq"} : !vv.int, !vv.int loc("gap.c":12:10)
  vv.ensure %same result %r : !vv.int loc("gap.c":12:3)
  return
}

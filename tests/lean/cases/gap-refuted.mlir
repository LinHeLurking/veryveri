// (e) The callee has a branch with an unmodelled call, but the caller passes the
// constant 5, so the branch condition 5 < 0 folds to false: the gap is on an
// infeasible path and must not block the claim.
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
func.func @refuted() {
  %five = vv.int.const 5 loc("gap.c":11:12)
  %r = vv.call @pick(%five) : (!vv.int) -> !vv.int loc("gap.c":11:8)
  %same = vv.cmp %r, %five {predicate = "eq"} : !vv.int, !vv.int loc("gap.c":12:10)
  vv.ensure %same result %r : !vv.int loc("gap.c":12:3)
  return
}

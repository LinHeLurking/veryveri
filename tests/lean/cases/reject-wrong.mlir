// Same function with a wrong reject clause (x > 0): the rejection happens for
// x < 0, so the clause is violated with a witness that satisfies x < 0.
func.func @reject_neg(%x: !vv.int) -> !vv.int {
  %z = vv.int.const 0 loc("rej.c":3:12)
  %ok = vv.cmp %x, %z {predicate = "sge"} : !vv.int, !vv.int loc("rej.c":3:10)
  vv.guard %ok {kind = "entry", failure = "reject"} loc("rej.c":4:3)
  %pos = vv.cmp %x, %z {predicate = "sgt"} : !vv.int, !vv.int loc("rej.c":6:12)
  vv.ensure %pos {on = "reject"} loc("rej.c":6:3)
  return %x : !vv.int loc("rej.c":8:3)
}

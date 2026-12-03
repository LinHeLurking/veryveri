// DESIGN 4.4: a rejection is an explicit refusal path.  The guard refuses when
// x < 0; the first ensure observes that rejection, the second the normal return.
func.func @reject_neg(%x: !vv.int) -> !vv.int {
  %z = vv.int.const 0 loc("rej.c":3:12)
  %ok = vv.cmp %x, %z {predicate = "sge"} : !vv.int, !vv.int loc("rej.c":3:10)
  vv.guard %ok {kind = "entry", failure = "reject"} loc("rej.c":4:3)
  %neg = vv.cmp %x, %z {predicate = "slt"} : !vv.int, !vv.int loc("rej.c":6:12)
  vv.ensure %neg {on = "reject"} loc("rej.c":6:3)
  vv.ensure %ok result %x : !vv.int loc("rej.c":7:3)
  return %x : !vv.int loc("rej.c":8:3)
}

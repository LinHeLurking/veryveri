// The rejecting guard fires on x < 0, but an earlier require forces x > 5: the
// hypotheses of the rejection path contradict each other.  The kernel accepts
// any clause under unsatisfiable hypotheses, so the backend must report
// `unknown` (the rejection path is unreachable), never `proved`.
func.func @vacuous(%x: !vv.int) -> !vv.int {
  %z = vv.int.const 0 loc("vac.c":3:12)
  %five = vv.int.const 5 loc("vac.c":3:20)
  %big = vv.cmp %x, %five {predicate = "sgt"} : !vv.int, !vv.int loc("vac.c":4:10)
  vv.require %big loc("vac.c":4:3)
  %ok = vv.cmp %x, %z {predicate = "sge"} : !vv.int, !vv.int loc("vac.c":5:10)
  vv.guard %ok {kind = "entry", failure = "reject"} loc("vac.c":6:3)
  %neg = vv.cmp %x, %z {predicate = "slt"} : !vv.int, !vv.int loc("vac.c":8:12)
  vv.ensure %neg {on = "reject"} loc("vac.c":8:3)
  return %x : !vv.int loc("vac.c":9:3)
}

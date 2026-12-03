// (2a) The rejecting guard refuses for every input (its condition is a
// literal false), while the function still declares a normal-return clause:
// there is no normal exit, so that clause is violated with the reason.
func.func @always_rejects(%x: !vv.int) {
  %false = arith.constant false loc("ne.c":3:12)
  vv.guard %false {kind = "entry", failure = "reject"} loc("ne.c":4:3)
  %same = vv.cmp %x, %x {predicate = "eq"} : !vv.int, !vv.int loc("ne.c":6:10)
  vv.ensure %same result %x : !vv.int loc("ne.c":6:3)
  return
}

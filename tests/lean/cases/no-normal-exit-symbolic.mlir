// (2b) The guard condition is symbolic and unsatisfiable (x < x), but the
// backend will not conclude "no normal exit" from a condition it cannot
// refute: the clause stays unknown, never violated.
func.func @never_returns(%x: !vv.int) {
  %lt = vv.cmp %x, %x {predicate = "slt"} : !vv.int, !vv.int loc("ne.c":12:10)
  vv.guard %lt {kind = "entry", failure = "reject"} loc("ne.c":13:3)
  %one = vv.int.const 1
  %same = vv.cmp %x, %x {predicate = "eq"} : !vv.int, !vv.int loc("ne.c":15:10)
  vv.ensure %same result %x : !vv.int loc("ne.c":15:3)
  return
}

// `x * x >= 0` is true but needs nonlinear reasoning.  The kernel must reject
// the generated proof and the result must not become `proved`.
func.func @square(%x: !vv.int) -> !vv.int {
  %zero = vv.int.const 0
  %sq = vv.mul %x, %x : !vv.int
  %ge = vv.cmp %sq, %zero {predicate = "sge"} : !vv.int, !vv.int
  vv.ensure %ge result %sq : !vv.int loc("sq.c":4:3)
  return %sq : !vv.int
}

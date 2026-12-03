// docs/mlir-migration.md: `ensure(x == x)` before an unknown-effect call is
// proved; a second `ensure` on that call's result is not.
func.func @isolation(%x: !vv.int) -> !vv.int {
  %eq = vv.cmp %x, %x {predicate = "eq"} : !vv.int, !vv.int
  vv.ensure %eq result %x : !vv.int loc("iso.c":3:3)
  %r = vv.opaque_call "native.batch"(%x) : (!vv.int) -> !vv.int loc("iso.c":4:8)
  %eq2 = vv.cmp %r, %r {predicate = "eq"} : !vv.int, !vv.int
  vv.ensure %eq2 result %r : !vv.int loc("iso.c":5:3)
  return %r : !vv.int
}

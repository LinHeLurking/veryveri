// A call whose effects and result are unknown: the claim reads its result, so
// the slice contains an unmodelled operation and must report a gap, not prove.
func.func @opaque(%x: !vv.int) -> !vv.int {
  %r = vv.opaque_call "native.batch"(%x) : (!vv.int) -> !vv.int loc("op.c":3:8)
  %eq = vv.cmp %r, %r {predicate = "eq"} : !vv.int, !vv.int
  vv.ensure %eq result %r : !vv.int loc("op.c":4:3)
  return %r : !vv.int
}

// `B` guarantees "the result is greater than x" under `x > 0`; the caller
// establishes `x > 0` itself, so a published summary decides the call without
// reading `B`'s body.
func.func @B(%x: !vv.int) -> !vv.int {
  %z = vv.int.const 0
  %pos = vv.cmp %x, %z {predicate = "sgt"} : !vv.int, !vv.int
  vv.require %pos {vv.reason = "x > 0"} loc("sum.c":4:3)
  %one = vv.int.const 1
  %r = vv.add %x, %one : !vv.int
  %gi = vv.cmp %r, %x {predicate = "sgt"} : !vv.int, !vv.int
  vv.ensure %gi result %r : !vv.int {vv.predicate = "the result is greater than x"} loc("sum.c":7:3)
  return %r : !vv.int
}
func.func @caller(%x: !vv.int) {
  %z = vv.int.const 0
  %pos = vv.cmp %x, %z {predicate = "sgt"} : !vv.int, !vv.int
  vv.require %pos {vv.reason = "x > 0"} loc("sum.c":12:3)
  %r = vv.call @B(%x) : (!vv.int) -> !vv.int loc("sum.c":13:12)
  %gi = vv.cmp %r, %x {predicate = "sgt"} : !vv.int, !vv.int
  vv.ensure %gi result %r : !vv.int loc("sum.c":14:3)
  return
}

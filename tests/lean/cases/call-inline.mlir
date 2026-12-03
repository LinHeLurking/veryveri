// `caller` reads `inc`'s result; the callee body is inlined into the slice.
func.func @inc(%x: !vv.int) -> !vv.int {
  %one = vv.int.const 1
  %r = vv.add %x, %one : !vv.int
  return %r : !vv.int
}

func.func @caller(%x: !vv.int) -> !vv.int {
  %r = vv.call @inc(%x) : (!vv.int) -> !vv.int
  %gt = vv.cmp %r, %x {predicate = "sgt"} : !vv.int, !vv.int
  vv.ensure %gt result %r : !vv.int loc("call.c":8:3)
  return %r : !vv.int
}

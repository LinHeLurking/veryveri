// `result = x - 1` with the claim `result > x`: false for every input.
func.func @decrement(%x: !vv.int) -> !vv.int {
  %one = vv.int.const 1
  %r = vv.sub %x, %one : !vv.int loc("dec.c":3:12)
  %gt = vv.cmp %r, %x {predicate = "sgt"} : !vv.int, !vv.int
  vv.ensure %gt result %r : !vv.int loc("dec.c":4:3)
  return %r : !vv.int
}

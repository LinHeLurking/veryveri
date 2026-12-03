// The mathematical-integer reading of `int f(int x) { return x + 1; }`:
// `!vv.int` is unbounded, so `result > x` holds without a domain condition.
func.func @f(%x: !vv.int) -> !vv.int {
  %one = vv.int.const 1
  %r = vv.add %x, %one : !vv.int
  %gt = vv.cmp %r, %x {predicate = "sgt"} : !vv.int, !vv.int
  vv.ensure %gt result %r : !vv.int loc("int_add.py":5:5)
  return %r : !vv.int
}

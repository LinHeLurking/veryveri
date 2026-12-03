// Same program with the source contract `require(x < INT_MAX)`: the overflow
// obligation is discharged by the entry condition and the claim is proved on
// the whole declared domain.
func.func @inc_dom(%x: i32) -> i32 {
  %max = arith.constant 2147483647 : i32
  %lt = arith.cmpi slt, %x, %max : i32
  vv.require %lt loc("int_add_dom.c":3:3)
  %one = arith.constant 1 : i32
  %r = arith.addi %x, %one : i32 loc("int_add_dom.c":4:10)
  %gt = arith.cmpi sgt, %r, %x : i32
  vv.ensure %gt result %r : i32 loc("int_add_dom.c":5:3)
  return %r : i32
}

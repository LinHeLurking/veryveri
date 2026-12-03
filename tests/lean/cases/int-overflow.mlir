// C/C++ `int f(int x) { return x + 1; }` at 32 bits.  `result > x` holds for
// every x for which the addition is defined; x = INT_MAX overflows, which is a
// domain obligation at the addition, not a property violation.
func.func @inc(%x: i32) -> i32 {
  %one = arith.constant 1 : i32
  %r = arith.addi %x, %one : i32 loc("int_add.c":3:10)
  %gt = arith.cmpi sgt, %r, %x : i32
  vv.ensure %gt result %r : i32 loc("int_add.c":4:3)
  return %r : i32
}

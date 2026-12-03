// A callee with a switch called with the constant 2: the other two edges are
// refuted after substitution, so exactly one path remains.
func.func @rank(%x: !vv.int) -> !vv.int {
  %one = vv.int.const 1 loc("sw.c":3:12)
  %isOne = vv.cmp %x, %one {predicate = "eq"} : !vv.int, !vv.int loc("sw.c":3:10)
  cf.cond_br %isOne, ^r1, ^next loc("sw.c":3:3)
^next:
  %two = vv.int.const 2 loc("sw.c":4:12)
  %isTwo = vv.cmp %x, %two {predicate = "eq"} : !vv.int, !vv.int loc("sw.c":4:10)
  cf.cond_br %isTwo, ^r2, ^r0 loc("sw.c":4:3)
^r1:
  %c1 = vv.int.const 1 loc("sw.c":6:12)
  cf.br ^join(%c1 : !vv.int) loc("sw.c":6:5)
^r2:
  %c2 = vv.int.const 2 loc("sw.c":7:12)
  cf.br ^join(%c2 : !vv.int) loc("sw.c":7:5)
^r0:
  %c0 = vv.int.const 0 loc("sw.c":8:12)
  cf.br ^join(%c0 : !vv.int) loc("sw.c":8:5)
^join(%r: !vv.int):
  return %r : !vv.int loc("sw.c":9:3)
}
func.func @const_caller() {
  %two = vv.int.const 2 loc("sw.c":13:12)
  %r = vv.call @rank(%two) : (!vv.int) -> !vv.int loc("sw.c":13:20)
  %z = vv.int.const 0 loc("sw.c":14:12)
  %ok = vv.cmp %r, %z {predicate = "sge"} : !vv.int, !vv.int loc("sw.c":14:10)
  vv.ensure %ok result %r : !vv.int loc("sw.c":14:3)
  return
}

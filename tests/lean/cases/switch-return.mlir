// Multi-block callee with a switch-style chain, joins carrying block
// arguments, and a path marked unreachable by the source (`llvm_unreachable`
// lowers to `vv.assume %false`).
func.func @rank(%x: !vv.int) -> !vv.int {
  %one = vv.int.const 1 loc("switch.c":3:10)
  %isOne = vv.cmp %x, %one {predicate = "eq"} : !vv.int, !vv.int loc("switch.c":3:10)
  cf.cond_br %isOne, ^high, ^next loc("switch.c":3:10)
^next:
  %two = vv.int.const 2 loc("switch.c":4:10)
  %isTwo = vv.cmp %x, %two {predicate = "eq"} : !vv.int, !vv.int loc("switch.c":4:10)
  cf.cond_br %isTwo, ^mid, ^low loc("switch.c":4:10)
^high:
  %three = vv.int.const 3 loc("switch.c":6:12)
  cf.br ^join(%three : !vv.int) loc("switch.c":6:5)
^mid:
  %twoValue = vv.int.const 2 loc("switch.c":8:12)
  cf.br ^join(%twoValue : !vv.int) loc("switch.c":8:5)
^low:
  %zero = vv.int.const 0 loc("switch.c":10:12)
  cf.br ^join(%zero : !vv.int) loc("switch.c":10:5)
^join(%rank: !vv.int):
  %done = arith.constant true loc("switch.c":12:3)
  cf.cond_br %done, ^exit(%rank : !vv.int), ^unreachable loc("switch.c":12:3)
^exit(%result: !vv.int):
  return %result : !vv.int loc("switch.c":13:5)
^unreachable:
  %false = arith.constant false loc("switch.c":14:3)
  vv.assume %false {reason = "the source marks this path unreachable"} loc("switch.c":14:3)
  %gap = vv.unsupported {what = "no value: unreachable path"} : !vv.int loc("switch.c":14:3)
  return %gap : !vv.int loc("switch.c":14:3)
}

func.func @rank_caller(%x: !vv.int) -> !vv.int {
  %r = vv.call @rank(%x) : (!vv.int) -> !vv.int loc("switch.c":18:12)
  %zero = vv.int.const 0 loc("switch.c":19:12)
  %nonneg = vv.cmp %r, %zero {predicate = "sge"} : !vv.int, !vv.int loc("switch.c":19:10)
  vv.ensure %nonneg result %r : !vv.int loc("switch.c":19:3)
  return %r : !vv.int loc("switch.c":20:3)
}

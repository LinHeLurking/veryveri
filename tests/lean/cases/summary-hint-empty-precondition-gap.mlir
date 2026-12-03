// Same as summary-hint-empty-precondition.mlir, but `A` does not require
// `x >= 0`: the summary premise is not established, the call is inlined, and
// the call-site precondition stays an unproved obligation naming `x >= 0`.
func.func @D(%x: !vv.int) -> !vv.int {
  %z = vv.int.const 0
  %ok = vv.cmp %x, %z {predicate = "sge"} : !vv.int, !vv.int
  vv.require %ok {vv.reason = "x >= 0"} loc("d.py":3:5)
  vv.ensure %ok result %x : !vv.int {vv.predicate = "result >= 0"} loc("d.py":4:5)
  return %x : !vv.int
}
func.func @A(%x: !vv.int) attributes {vv.dependencies = ["D"]} {
  %z = vv.int.const 0
  %r = vv.call @D(%x) : (!vv.int) -> !vv.int loc("a.py":9:11)
  %ok = vv.cmp %r, %z {predicate = "sge"} : !vv.int, !vv.int
  vv.ensure %ok result %r : !vv.int loc("a.py":10:5)
  return
}

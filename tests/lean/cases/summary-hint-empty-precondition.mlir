// `D` returns its parameter and guarantees "result >= 0" under `x >= 0`.  The
// hint carries no precondition text, so the backend uses the module's
// `vv.require` for the premise; `A`'s own `require x >= 0` establishes it.
func.func @D(%x: !vv.int) -> !vv.int {
  %z = vv.int.const 0
  %ok = vv.cmp %x, %z {predicate = "sge"} : !vv.int, !vv.int
  vv.require %ok {vv.reason = "x >= 0"} loc("d.py":3:5)
  vv.ensure %ok result %x : !vv.int {vv.predicate = "result >= 0"} loc("d.py":4:5)
  return %x : !vv.int
}
func.func @A(%x: !vv.int) attributes {vv.dependencies = ["D"]} {
  %z = vv.int.const 0
  %pre = vv.cmp %x, %z {predicate = "sge"} : !vv.int, !vv.int
  vv.require %pre {vv.reason = "x >= 0"} loc("a.py":8:5)
  %r = vv.call @D(%x) : (!vv.int) -> !vv.int loc("a.py":9:11)
  %ok = vv.cmp %r, %z {predicate = "sge"} : !vv.int, !vv.int
  vv.ensure %ok result %r : !vv.int loc("a.py":10:5)
  return
}

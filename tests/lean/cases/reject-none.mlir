// A function with no rejection path: an ensure on reject must be an explicit
// located gap, never a proof.
func.func @never_rejects(%x: !vv.int) -> !vv.int {
  %z = vv.int.const 0 loc("nr.c":3:12)
  %c = vv.cmp %x, %z {predicate = "sge"} : !vv.int, !vv.int loc("nr.c":3:10)
  vv.ensure %c {on = "reject"} loc("nr.c":4:3)
  return %x : !vv.int loc("nr.c":5:3)
}

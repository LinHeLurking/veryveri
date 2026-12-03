// The clause observes the reject exit; the Lean v1 fragment models normal
// returns only, so this must be an explicit gap, never a proof.
func.func @guard(%x: !vv.int) {
  %zero = vv.int.const 0
  %ok = vv.cmp %x, %zero {predicate = "sge"} : !vv.int, !vv.int
  vv.require %ok {on_reject} loc("guard.c":3:3)
  vv.ensure %ok {on = "reject"} loc("guard.c":4:3)
  return
}

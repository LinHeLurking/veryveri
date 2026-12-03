// `vv.require {on_reject}` then `vv.ensure {on = "reject"}` with no guard and no
// rejection announcement: no rejection path reaches the observation, so the
// backend reports an explicit gap about the missing path, never a proof.
func.func @guard(%x: !vv.int) {
  %zero = vv.int.const 0
  %ok = vv.cmp %x, %zero {predicate = "sge"} : !vv.int, !vv.int
  vv.require %ok {on_reject} loc("guard.c":3:3)
  vv.ensure %ok {on = "reject"} loc("guard.c":4:3)
  return
}

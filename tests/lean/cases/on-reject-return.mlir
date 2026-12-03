// The function rejects when x < 0 and declares `require {on_reject} x >= 0`:
// normal return is forbidden for x < 0.  The guard enforces it, so a
// normal-return observation is proved and the on_reject condition is reported.
func.func @guarded(%x: !vv.int) -> !vv.int {
  %z = vv.int.const 0 loc("orj.c":3:12)
  %ok = vv.cmp %x, %z {predicate = "sge"} : !vv.int, !vv.int loc("orj.c":3:10)
  vv.require %ok {on_reject} loc("orj.c":4:3)
  vv.guard %ok {kind = "entry", failure = "reject"} loc("orj.c":5:3)
  %nonneg = vv.cmp %x, %z {predicate = "sge"} : !vv.int, !vv.int loc("orj.c":7:12)
  vv.ensure %nonneg result %x : !vv.int loc("orj.c":7:3)
  return %x : !vv.int loc("orj.c":8:3)
}

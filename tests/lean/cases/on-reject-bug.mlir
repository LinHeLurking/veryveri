// Same contract with the guard removed: negative x returns normally although
// the on_reject require forbids it.  Violated, with a witness x < 0 located at
// the require.  The ensure itself (x == x) holds, so the violation comes from
// the contract.
func.func @unguarded(%x: !vv.int) -> !vv.int {
  %z = vv.int.const 0 loc("orb.c":3:12)
  %ok = vv.cmp %x, %z {predicate = "sge"} : !vv.int, !vv.int loc("orb.c":3:10)
  vv.require %ok {on_reject} loc("orb.c":4:3)
  %same = vv.cmp %x, %x {predicate = "eq"} : !vv.int, !vv.int loc("orb.c":6:12)
  vv.ensure %same result %x : !vv.int loc("orb.c":6:3)
  return %x : !vv.int loc("orb.c":7:3)
}

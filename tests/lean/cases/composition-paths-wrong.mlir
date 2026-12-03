// A calls B; B returns directly (x == 0), through C (x > 0) or through D (x < 0).
// Claim in A: result == x.  Three execution paths: [A,B], [A,B,C], [A,B,D].
func.func @C(%x: !vv.int) -> !vv.int {
  return %x : !vv.int loc("comp.c":3:3)
}
func.func @D(%x: !vv.int) -> !vv.int {
  %one = vv.int.const 1 loc("comp.c":6:12)
  %w = vv.add %x, %one : !vv.int loc("comp.c":6:10)
  return %w : !vv.int loc("comp.c":6:3)
}
func.func @B(%x: !vv.int) -> !vv.int {
  %z = vv.int.const 0 loc("comp.c":10:12)
  %pos = vv.cmp %x, %z {predicate = "sgt"} : !vv.int, !vv.int loc("comp.c":10:10)
  cf.cond_br %pos, ^pos, ^rest loc("comp.c":10:3)
^pos:
  %c = vv.call @C(%x) : (!vv.int) -> !vv.int loc("comp.c":11:12)
  return %c : !vv.int loc("comp.c":11:5)
^rest:
  %neg = vv.cmp %x, %z {predicate = "slt"} : !vv.int, !vv.int loc("comp.c":12:10)
  cf.cond_br %neg, ^neg, ^zero loc("comp.c":12:3)
^neg:
  %d = vv.call @D(%x) : (!vv.int) -> !vv.int loc("comp.c":13:12)
  return %d : !vv.int loc("comp.c":13:5)
^zero:
  return %z : !vv.int loc("comp.c":14:5)
}
func.func @A(%x: !vv.int) {
  %r = vv.call @B(%x) : (!vv.int) -> !vv.int loc("comp.c":20:12)
  %same = vv.cmp %r, %x {predicate = "eq"} : !vv.int, !vv.int loc("comp.c":21:10)
  vv.ensure %same result %r : !vv.int loc("comp.c":21:3)
  return
}

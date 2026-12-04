// Folds over a symbolic list, decided by induction when the claim is its own
// invariant.  (e) min-style accumulator: result <= init.
func.func @weakest_induct(%levels: !vv.seq<!vv.int>, %own: !vv.int) {
  %least = vv.fold %levels, %own {binder = "d"} : !vv.seq<!vv.int>, !vv.int -> !vv.int {
  ^bb0(%d: !vv.int, %e: !vv.int):
    %weaker = vv.cmp %d, %e {predicate = "slt"} : !vv.int, !vv.int
    %next = scf.if %weaker -> (!vv.int) {
      scf.yield %d : !vv.int
    } else {
      scf.yield %e : !vv.int
    }
    vv.yield %next : !vv.int
  }
  %ok = vv.cmp %least, %own {predicate = "sle"} : !vv.int, !vv.int loc("ind.c":13:3)
  vv.ensure %ok result %least : !vv.int loc("ind.c":13:3)
  return
}
// (f) True (only 0 is reachable) but not inductive: the invariant `acc != 1`
// is not preserved from acc = 2.
func.func @not_inductive(%xs: !vv.seq<!vv.int>) {
  %zero = vv.int.const 0
  %one = vv.int.const 1
  %two = vv.int.const 2
  %r = vv.fold %xs, %zero {binder = "d"} : !vv.seq<!vv.int>, !vv.int -> !vv.int {
  ^bb0(%d: !vv.int, %acc: !vv.int):
    %isz = vv.cmp %acc, %zero {predicate = "eq"} : !vv.int, !vv.int
    %n = scf.if %isz -> (!vv.int) {
      scf.yield %zero : !vv.int
    } else {
      %is2 = vv.cmp %acc, %two {predicate = "eq"} : !vv.int, !vv.int
      %m = scf.if %is2 -> (!vv.int) {
        scf.yield %one : !vv.int
      } else {
        scf.yield %acc : !vv.int
      }
      scf.yield %m : !vv.int
    }
    vv.yield %n : !vv.int
  }
  %ne = vv.cmp %r, %one {predicate = "ne"} : !vv.int, !vv.int loc("ind.c":38:3)
  vv.ensure %ne result %r : !vv.int loc("ind.c":38:3)
  return
}
// (g) False: the least element equals the start only when nothing is smaller.
func.func @wrong_claim(%levels: !vv.seq<!vv.int>, %own: !vv.int) {
  %least = vv.fold %levels, %own {binder = "d"} : !vv.seq<!vv.int>, !vv.int -> !vv.int {
  ^bb0(%d: !vv.int, %e: !vv.int):
    %weaker = vv.cmp %d, %e {predicate = "slt"} : !vv.int, !vv.int
    %next = scf.if %weaker -> (!vv.int) {
      scf.yield %d : !vv.int
    } else {
      scf.yield %e : !vv.int
    }
    vv.yield %next : !vv.int
  }
  %same = vv.cmp %least, %own {predicate = "eq"} : !vv.int, !vv.int loc("ind.c":52:3)
  vv.ensure %same result %least : !vv.int loc("ind.c":52:3)
  return
}

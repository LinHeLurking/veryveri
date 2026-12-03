// (b) A two-element sequence built by seq.append.  The weakest element is at
// most x (proved); claiming it equals x is wrong when y < x (violated).
func.func @two_ok(%x: !vv.int, %y: !vv.int) {
  %none = vv.seq.empty : !vv.seq<!vv.int>
  %one = vv.seq.append %none, %x : !vv.seq<!vv.int>, !vv.int
  %two = vv.seq.append %one, %y : !vv.seq<!vv.int>, !vv.int
  %least = vv.fold %two, %x {binder = "d"} : !vv.seq<!vv.int>, !vv.int -> !vv.int {
  ^bb0(%d: !vv.int, %e: !vv.int):
    %weaker = vv.cmp %d, %e {predicate = "slt"} : !vv.int, !vv.int
    %next = scf.if %weaker -> (!vv.int) {
      scf.yield %d : !vv.int
    } else {
      scf.yield %e : !vv.int
    }
    vv.yield %next : !vv.int
  }
  %ok = vv.cmp %least, %x {predicate = "sle"} : !vv.int, !vv.int loc("seq.c":14:3)
  vv.ensure %ok result %least : !vv.int loc("seq.c":14:3)
  return
}
func.func @two_wrong(%x: !vv.int, %y: !vv.int) {
  %none = vv.seq.empty : !vv.seq<!vv.int>
  %one = vv.seq.append %none, %x : !vv.seq<!vv.int>, !vv.int
  %two = vv.seq.append %one, %y : !vv.seq<!vv.int>, !vv.int
  %least = vv.fold %two, %x {binder = "d"} : !vv.seq<!vv.int>, !vv.int -> !vv.int {
  ^bb0(%d: !vv.int, %e: !vv.int):
    %weaker = vv.cmp %d, %e {predicate = "slt"} : !vv.int, !vv.int
    %next = scf.if %weaker -> (!vv.int) {
      scf.yield %d : !vv.int
    } else {
      scf.yield %e : !vv.int
    }
    vv.yield %next : !vv.int
  }
  %bad = vv.cmp %least, %x {predicate = "eq"} : !vv.int, !vv.int loc("seq.c":30:3)
  vv.ensure %bad result %least : !vv.int loc("seq.c":30:3)
  return
}

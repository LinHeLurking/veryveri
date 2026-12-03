// (d) Fold over a symbolic sequence parameter: the claim (the weakest element
// is at most the start) is true but needs induction on the list.  The backend
// does not attempt induction, so the claim stays unknown.
func.func @weakest_symbolic(%levels: !vv.seq<!vv.int>, %own: !vv.int) {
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
  %ok = vv.cmp %least, %own {predicate = "sle"} : !vv.int, !vv.int loc("seq.c":13:3)
  vv.ensure %ok result %least : !vv.int loc("seq.c":13:3)
  return
}

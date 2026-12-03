// (a) Fold computing the weakest element over a sequence built in the caller.
// The sequence is empty, so the fold returns its initial accumulator.
func.func @weakest_empty(%own: !vv.int) {
  %none = vv.seq.empty : !vv.seq<!vv.int>
  %least = vv.fold %none, %own {binder = "dependency"} : !vv.seq<!vv.int>, !vv.int -> !vv.int {
  ^bb0(%dependency: !vv.int, %effective: !vv.int):
    %weaker = vv.cmp %dependency, %effective {predicate = "slt"} : !vv.int, !vv.int
    %next = scf.if %weaker -> (!vv.int) {
      scf.yield %dependency : !vv.int
    } else {
      scf.yield %effective : !vv.int
    }
    vv.yield %next : !vv.int
  }
  %same = vv.cmp %least, %own {predicate = "eq"} : !vv.int, !vv.int loc("seq.c":12:3)
  vv.ensure %same result %least : !vv.int loc("seq.c":12:3)
  return
}

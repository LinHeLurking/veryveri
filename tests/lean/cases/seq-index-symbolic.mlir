// (e) Indexing a symbolic sequence with a symbolic index: the in-bounds
// obligation cannot be discharged, so the claim stays unknown and names it.
func.func @sym_index(%xs: !vv.seq<!vv.int>, %i: !vv.int) {
  %v = vv.index %xs, %i : !vv.seq<!vv.int>, !vv.int -> !vv.int loc("idx.c":26:10)
  %same = vv.cmp %v, %v {predicate = "eq"} : !vv.int, !vv.int loc("idx.c":27:10)
  vv.ensure %same result %v : !vv.int loc("idx.c":27:3)
  return
}

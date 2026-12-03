// (a) Index into a literal sequence with an in-bounds literal index: proved.
// (b) The same sequence with an out-of-bounds index: the in-bounds definedness
//     obligation fails, reported with the index value, never a crash.
func.func @in_bounds() {
  %ten = vv.int.const 10
  %twenty = vv.int.const 20
  %none = vv.seq.empty : !vv.seq<!vv.int>
  %one = vv.seq.append %none, %ten : !vv.seq<!vv.int>, !vv.int
  %two = vv.seq.append %one, %twenty : !vv.seq<!vv.int>, !vv.int
  %idx = vv.int.const 1
  %v = vv.index %two, %idx : !vv.seq<!vv.int>, !vv.int -> !vv.int loc("idx.c":8:10)
  %expected = vv.int.const 20
  %ok = vv.cmp %v, %expected {predicate = "eq"} : !vv.int, !vv.int loc("idx.c":9:10)
  vv.ensure %ok result %v : !vv.int loc("idx.c":9:3)
  return
}
func.func @out_of_bounds() {
  %ten = vv.int.const 10
  %twenty = vv.int.const 20
  %none = vv.seq.empty : !vv.seq<!vv.int>
  %one = vv.seq.append %none, %ten : !vv.seq<!vv.int>, !vv.int
  %two = vv.seq.append %one, %twenty : !vv.seq<!vv.int>, !vv.int
  %idx = vv.int.const 3
  %v = vv.index %two, %idx : !vv.seq<!vv.int>, !vv.int -> !vv.int loc("idx.c":18:10)
  %same = vv.cmp %v, %v {predicate = "eq"} : !vv.int, !vv.int loc("idx.c":19:10)
  vv.ensure %same result %v : !vv.int loc("idx.c":19:3)
  return
}

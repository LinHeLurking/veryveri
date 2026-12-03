// (c) The length of an appended sequence is one.
func.func @len_one(%x: !vv.int) {
  %none = vv.seq.empty : !vv.seq<!vv.int>
  %one = vv.seq.append %none, %x : !vv.seq<!vv.int>, !vv.int
  %count = vv.len %one : !vv.seq<!vv.int>
  %lit = vv.int.const 1
  %is = vv.cmp %count, %lit {predicate = "eq"} : !vv.int, !vv.int loc("seq.c":7:3)
  vv.ensure %is result %count : !vv.int loc("seq.c":7:3)
  return
}

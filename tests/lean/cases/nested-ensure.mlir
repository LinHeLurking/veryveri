// An observation point inside an `scf.if` region is its own claim: the branch
// condition is a hypothesis, and the enclosing prefix is compiled along the
// path that reaches it.
func.func @nested(%x: !vv.int, %flag: i1) {
  %z = vv.int.const 0
  %pos = vv.cmp %x, %z {predicate = "sgt"} : !vv.int, !vv.int
  vv.require %pos loc("p.py":8:3)
  scf.if %flag {
    %ok = vv.cmp %x, %z {predicate = "sge"} : !vv.int, !vv.int
    vv.ensure %ok result %x : !vv.int loc("p.py":10:9)
  } else {
  } loc("p.py":9:3)
  return
}

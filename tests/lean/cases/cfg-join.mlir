// A claim after a control-flow join: block arguments merge into
// `if cond then value else value` over the incoming paths.
func.func @after_join(%x: !vv.int) {
  %z = vv.int.const 0 loc("j.c":3:9)
  %pos = vv.cmp %x, %z {predicate = "sgt"} : !vv.int, !vv.int loc("j.c":3:9)
  cf.cond_br %pos, ^a, ^b loc("j.c":3:3)
^a:
  %one = vv.int.const 1 loc("j.c":4:12)
  cf.br ^join(%one : !vv.int) loc("j.c":4:5)
^b:
  %minus = vv.int.const -1 loc("j.c":5:12)
  cf.br ^join(%minus : !vv.int) loc("j.c":5:5)
^join(%r: !vv.int):
  %nonzero = vv.cmp %r, %z {predicate = "ne"} : !vv.int, !vv.int loc("j.c":7:12)
  vv.ensure %nonzero result %r : !vv.int loc("j.c":7:5)
  return loc("j.c":8:3)
}

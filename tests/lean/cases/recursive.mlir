// A callee that calls itself: the backend must report an explicit gap at the
// recursive call and at the callee body, and must terminate.
func.func @rec(%x: !vv.int) -> !vv.int attributes {vv.domain = "x: int"} {
  %r = vv.call @rec(%x) : (!vv.int) -> !vv.int loc("rec.c":2:8)
  return %r : !vv.int loc("rec.c":3:3)
} loc("rec.c":1:1)

func.func @rec_caller(%x: !vv.int) -> !vv.int {
  %r = vv.call @rec(%x) : (!vv.int) -> !vv.int loc("rec.c":6:8)
  %same = vv.cmp %r, %r {predicate = "eq"} : !vv.int, !vv.int loc("rec.c":7:10)
  vv.ensure %same result %r : !vv.int loc("rec.c":7:3)
  return %r : !vv.int loc("rec.c":8:3)
}

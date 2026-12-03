// docs/DESIGN.md §12 "一个性质经过四个分支": each `ensure` is its own claim with
// its branch condition as a hypothesis.
//   A: x > 0  =>  ensure x >= 0        proved
//   B: x <= 0 =>  ensure x <= 0        proved
//   C: x > 0  =>  ensure 0 > x         violated (concrete witness)
//   D: opaque call, then ensure        unknown at the call
func.func @four(%x: !vv.int) {
  %z = vv.int.const 0 loc("four.c":3:12)
  %pos = vv.cmp %x, %z {predicate = "sgt"} : !vv.int, !vv.int loc("four.c":3:10)
  scf.if %pos {
    %nonneg = vv.cmp %x, %z {predicate = "sge"} : !vv.int, !vv.int loc("four.c":5:12)
    vv.ensure %nonneg result %x : !vv.int loc("four.c":5:5)
    %wrong = vv.cmp %z, %x {predicate = "sgt"} : !vv.int, !vv.int loc("four.c":6:14)
    vv.ensure %wrong result %x : !vv.int loc("four.c":6:5)
  } else {
    %nonpos = vv.cmp %x, %z {predicate = "sle"} : !vv.int, !vv.int loc("four.c":8:12)
    vv.ensure %nonpos result %x : !vv.int loc("four.c":8:5)
  }
  %r = vv.opaque_call "native.batch"(%x) : (!vv.int) -> !vv.int loc("four.c":11:8)
  %same = vv.cmp %r, %r {predicate = "eq"} : !vv.int, !vv.int loc("four.c":12:10)
  vv.ensure %same result %r : !vv.int loc("four.c":12:5)
  return
}

// A fully closed subtraction has no expected type in the claim definition; the
// backend ascribes every integer literal `: Int`, so `0 - 1` is Int subtraction
// (`-1`), not Nat truncation (`0`).
func.func @closed_neg() {
  %z = vv.int.const 0
  %one = vv.int.const 1
  %d = vv.sub %z, %one : !vv.int
  %neg = vv.cmp %d, %z {predicate = "slt"} : !vv.int, !vv.int
  vv.ensure %neg result %d : !vv.int loc("neg.c":9:3)
  return
}
// Symbolic subtraction keeps its Int type from the parameter; its negation has
// a concrete witness (x = 0).
func.func @sym_neg(%x: !vv.int) {
  %one = vv.int.const 1
  %d = vv.sub %x, %one : !vv.int
  %z = vv.int.const 0
  %ge = vv.cmp %d, %z {predicate = "sge"} : !vv.int, !vv.int
  vv.ensure %ge result %d : !vv.int loc("neg.c":17:3)
  return
}

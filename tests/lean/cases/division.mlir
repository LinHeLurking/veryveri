// `result = x / y` with the claim `result == result`: the claim holds wherever
// the division is defined, and y = 0 is a domain obligation at the division.
func.func @div(%x: !vv.int, %y: !vv.int) -> !vv.int {
  %q = vv.div %x, %y : !vv.int loc("div.c":3:10)
  %eq = vv.cmp %q, %q {predicate = "eq"} : !vv.int, !vv.int
  vv.ensure %eq result %q : !vv.int loc("div.c":4:3)
  return %q : !vv.int
}

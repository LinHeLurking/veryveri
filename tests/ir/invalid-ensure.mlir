// `ensure` observes one of the exits the core knows how to attribute evidence
// to; anything else is rejected while parsing the clause.
func.func @bad_on(%value: !vv.int) {
  %zero = vv.int.const 0
  %ok = vv.cmp %value, %zero {predicate = 3 : i64} : !vv.int, !vv.int
  // expected-error@+1 {{expects `on` to be "return", "reject" or "exit", got "sometimes"}}
  vv.ensure %ok {on = "sometimes"}
  return
}

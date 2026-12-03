// String concatenation joins strings and produces one; mixing in a value of
// another type is rejected rather than silently rendered.

func.func @concat_needs_strings(%count: !vv.int) -> !vv.string {
  %text = vv.string.const "count: "
  // expected-error@+1 {{concatenates '!vv.string' and '!vv.int', expected two strings}}
  %bad = vv.string.concat %text, %count : !vv.string, !vv.int -> !vv.string
  return %bad : !vv.string
}

// -----

func.func @concat_produces_a_string(%a: !vv.string, %b: !vv.string) -> !vv.int {
  %zero = vv.int.const 0
  // expected-error@+1 {{produces '!vv.int', expected a string}}
  %bad = vv.string.concat %a, %b : !vv.string, !vv.string -> !vv.int
  return %zero : !vv.int
}

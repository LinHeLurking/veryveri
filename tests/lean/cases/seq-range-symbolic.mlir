// (f) A range whose bounds are symbolic: the expansion needs a known length,
// so the range is an explicit gap carrying its bound obligation.
func.func @sym_range(%lo: !vv.int, %hi: !vv.int) {
  %r = vv.range %lo, %hi : !vv.int, !vv.int -> !vv.seq<!vv.int> loc("rng.c":20:10)
  %len = vv.len %r : !vv.seq<!vv.int>
  %zero = vv.int.const 0
  %nonneg = vv.cmp %len, %zero {predicate = "sge"} : !vv.int, !vv.int loc("rng.c":22:10)
  vv.ensure %nonneg result %len : !vv.int loc("rng.c":22:3)
  return
}

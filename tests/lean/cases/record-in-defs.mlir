// A record type used only inside the dependency slice (a callee's parameter and
// body) must still be declared: the generated definitions mention it even
// though the claim's own parameters are scalars.
func.func @takes_record(%r: !vv.record<n: !vv.int, tag: !vv.string>) -> !vv.int {
  %n = vv.field %r {field = "n"} : !vv.record<n: !vv.int, tag: !vv.string> -> !vv.int loc("rec.c":3:10)
  return %n : !vv.int loc("rec.c":4:3)
}
func.func @builds_record(%x: !vv.int) -> !vv.int {
  %tag = vv.string.const "s" loc("rec.c":7:12)
  %rec = vv.construct(%x, %tag) {fields = ["n", "tag"]} : (!vv.int, !vv.string) -> !vv.record<n: !vv.int, tag: !vv.string> loc("rec.c":7:3)
  %r = vv.call @takes_record(%rec) : (!vv.record<n: !vv.int, tag: !vv.string>) -> !vv.int loc("rec.c":8:12)
  return %r : !vv.int loc("rec.c":9:3)
}
// Scalar parameters and a record-free slice: the record types appear only in
// the other functions' signatures and bodies, which still get definitions.
func.func @identity(%x: !vv.int) -> !vv.int {
  return %x : !vv.int loc("rec.c":11:3)
}
func.func @scalar_claim(%x: !vv.int) {
  %r = vv.call @identity(%x) : (!vv.int) -> !vv.int loc("rec.c":13:12)
  %same = vv.cmp %r, %x {predicate = "eq"} : !vv.int, !vv.int loc("rec.c":14:10)
  vv.ensure %same result %r : !vv.int loc("rec.c":14:3)
  return
}
// The same record type as a claim parameter.
func.func @record_claim(%input: !vv.record<n: !vv.int, tag: !vv.string>) {
  %n = vv.field %input {field = "n"} : !vv.record<n: !vv.int, tag: !vv.string> -> !vv.int loc("rec.c":19:10)
  %r = vv.call @takes_record(%input) : (!vv.record<n: !vv.int, tag: !vv.string>) -> !vv.int loc("rec.c":20:12)
  %same = vv.cmp %r, %n {predicate = "eq"} : !vv.int, !vv.int loc("rec.c":21:10)
  vv.ensure %same result %r : !vv.int loc("rec.c":21:3)
  return
}

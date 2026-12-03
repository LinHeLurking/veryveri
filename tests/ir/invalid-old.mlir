// The generic form bypasses the custom parser, so this checks the operation
// verifier itself: an old value can only be read out of a snapshot.
func.func @bad_old(%value: !vv.string) {
  // expected-error@+1 {{expects a snapshot operand, got '!vv.string'}}
  %old = "vv.old"(%value) : (!vv.string) -> !vv.int
  return
}

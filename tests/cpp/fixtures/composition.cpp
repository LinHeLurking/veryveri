// Acceptance case (b): the A -> B, C, D composition example from
// docs/mlir-migration.md ("A 调用 B、C、D 的逐路径报告").
//
// `A` calls B, then either C or D depending on the branch `B` makes reachable.
// The module must contain a `vv.call` to each of them, each definition must be
// present so the call resolves, and the property on `A` must produce exactly
// one claim per `ensure`.

#include <veryveri/verification.h>

// B returns max(x, -2): two return paths, one of them a conditional.
int B(int x) { return x > -2 ? x : -2; }

// C is only called with a non-negative argument.
int C(int x) { return x + 1; }

// D is only reached with a negative argument, and negates it.
int D(int x) { return -x; }

int A(int x) {
  int b = B(x);
  if (b >= 0)
    return C(b);
  return D(b);
}

V_VERIFY_PROPERTY("A returns a non-negative value", (int x)) {
  int result = A(x);
  V_ENSURE(result >= 0);
}

// Acceptance case (d): `int f(int x) { return x + 1; }` with `result > x`.
//
// `!vv.int` is the mathematical integer, but the C++ source type is a 32-bit
// signed integer.  The lowering must not silently assume the machine result
// equals the mathematical one: `x + 1` carries a domain obligation
// (`x < INT_MAX`) recorded at the addition's own location and on `f`'s
// declared domain (docs/mlir-migration.md, "条件结论" table).

#include <veryveri/verification.h>

int f(int x) { return x + 1; }

V_VERIFY_PROPERTY("increment is greater than its argument", (int x)) {
  int result = f(x);
  V_ENSURE(result > x);
}

// The same property with the domain written down: the obligation is now part of
// the declared input domain instead of being a remaining condition.
V_VERIFY_PROPERTY("increment is greater on the declared domain", (int x)) {
  V_REQUIRE(x < 2147483647);
  int result = f(x);
  V_ENSURE(result > x);
}

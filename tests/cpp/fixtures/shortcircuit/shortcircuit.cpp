// Short-circuit forms.  `a || b` must evaluate to `a ? true : b` — with the
// constant on the wrong side it silently becomes `!a || b`, which changes
// verdicts rather than merely losing precision.  `&&` is `a ? b : false`.
// Truth tables, so a swap on either side is a wrong value the checker catches.

#include <veryveri/verification.h>

// `||` and the ternary in one expression, the shape that was wrong.
int f(int a, int b) { return (a > 0 || b > 0) ? 1 : 0; }

// `&&` for contrast: the constant belongs in the else-region.
int g(int a, int b) { return (a > 0 && b > 0) ? 1 : 0; }

// `!` over a chain: negation of the whole (already short-circuiting) value.
int negated(int a, int b) { return !(a > 0 && b > 0) ? 1 : 0; }

// An `&&` chain: `(a && b) && c`, the mirror image of the `||` chain.
int and_chain(int a, int b, int c) { return (a > 0 && b > 0 && c > 0) ? 1 : 0; }

// A chain must short-circuit left to right: `(a || b) || c`.
int chained(int a, int b, int c) { return (a > 0 || b > 0 || c > 0) ? 1 : 0; }

V_VERIFY_PROPERTY("or is true exactly when some operand is", ()) {
  V_ENSURE(f(1, 1) == 1);
  V_ENSURE(f(1, 0) == 1);
  V_ENSURE(f(0, 1) == 1);
  V_ENSURE(f(0, 0) == 0);
}

V_VERIFY_PROPERTY("and is true exactly when both operands are", ()) {
  V_ENSURE(g(1, 1) == 1);
  V_ENSURE(g(1, 0) == 0);
  V_ENSURE(g(0, 1) == 0);
  V_ENSURE(g(0, 0) == 0);
}

V_VERIFY_PROPERTY("negation is the complement of the chain", ()) {
  V_ENSURE(negated(1, 1) == 0);
  V_ENSURE(negated(1, 0) == 1);
  V_ENSURE(negated(0, 1) == 1);
  V_ENSURE(negated(0, 0) == 1);
}

V_VERIFY_PROPERTY("a chain short-circuits left to right", ()) {
  V_ENSURE(chained(1, 0, 0) == 1);
  V_ENSURE(chained(0, 1, 0) == 1);
  V_ENSURE(chained(0, 0, 1) == 1);
  V_ENSURE(chained(0, 0, 0) == 0);
}

V_VERIFY_PROPERTY("an and chain is true only when every operand is", ()) {
  V_ENSURE(and_chain(1, 1, 1) == 1);
  V_ENSURE(and_chain(1, 1, 0) == 0);
  V_ENSURE(and_chain(1, 0, 1) == 0);
}

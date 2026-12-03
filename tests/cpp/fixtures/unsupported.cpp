// Acceptance case (c): constructs outside the analysed slice.
//
// Neither the `for` loop nor the call through a function pointer is modelled.
// Both must appear as `vv.unsupported` with their own source location plus a
// recorded gap, and the module must still verify: a gap makes the affected
// claim unknown, it never makes the module invalid.

#include <veryveri/verification.h>

int total(int n) {
  int sum = 0;
  for (int index = 0; index < n; index = index + 1) {
    sum = sum + index;
  }
  return sum;
}

typedef int (*callback)(int);

int apply(callback function, int value) { return function(value); }

// Declared, never defined in the analysed slice: the call has to become an
// opaque call with its own gap rather than being dropped.
extern int external_lookup(int key);

V_VERIFY_PROPERTY("lookup result is a key", (int key)) {
  int result = external_lookup(key);
  V_ENSURE(result == key);
}

V_VERIFY_PROPERTY("total is non-negative", (int n)) {
  int result = total(n);
  V_ENSURE(result >= 0);
}

V_VERIFY_PROPERTY("apply returns what its callback returns", (callback function, int x)) {
  int result = apply(function, x);
  V_ENSURE(result == x);
}

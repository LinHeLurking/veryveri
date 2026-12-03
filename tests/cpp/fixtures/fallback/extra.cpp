// The compilation database does not list this file.  The frontend must parse it
// anyway, with the include paths of a command the database does record, and say
// so in a warning: a missing build entry is a gap the developer can see, not a
// silent omission of the property.

#include <veryveri/verification.h>

int twice(int value) { return value + value; }

V_VERIFY_PROPERTY("twice is even", (int value)) {
  int result = twice(value);
  V_ENSURE(result == value + value);
}

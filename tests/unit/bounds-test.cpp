// A bounded conclusion covers the range it states and nothing wider.

#include "core/proofs/DomainBounds.h"
#include "llvm/Support/raw_ostream.h"

using namespace veryveri::proofs;

static int failures = 0;
#define CHECK(condition)                                                       \
  do {                                                                         \
    if (!(condition)) {                                                        \
      llvm::errs() << __FILE__ << ':' << __LINE__ << ": check failed: "        \
                   << #condition << '\n';                                     \
      ++failures;                                                              \
    }                                                                          \
  } while (false)

static void checkCommonShapes() {
  BoundMap chained = parseBounds("0 <= amount <= 100");
  CHECK(chained.count("amount") == 1);
  CHECK(chained["amount"].lower == 0 && chained["amount"].upper == 100);

  BoundMap strict = parseBounds("0 < x < 10");
  CHECK(strict["x"].lowerStrict && strict["x"].upperStrict);

  BoundMap single = parseBounds("x >= 5");
  CHECK(single["x"].lower == 5 && !single["x"].upper);

  BoundMap equality = parseBounds("state == 3");
  CHECK(equality["state"].lower == 3 && equality["state"].upper == 3);

  BoundMap negative = parseBounds("n >= -7");
  CHECK(negative["n"].lower == -7);
}

static void checkIntervalShape() {
  BoundMap closed = parseBounds("amount in [0, 100]");
  CHECK(closed["amount"].lower == 0 && closed["amount"].upper == 100);
  CHECK(!closed["amount"].upperStrict);
  BoundMap half = parseBounds("amount in [0, 100)");
  CHECK(half["amount"].upperStrict);
}

static void checkDescriptiveTextIsTolerated() {
  // The frontends put type prose next to the domain; it must not hide a bound.
  BoundMap bounds = parseBounds(
      "x: int (signed 32-bit, as `!vv.int`); 0 <= amount <= 100");
  CHECK(bounds.count("amount") == 1);
  CHECK(bounds["amount"].upper == 100);
}

static void checkCoverage() {
  BoundMap covered = parseBounds("0 <= amount <= 100");
  CHECK(covers(covered, parseBounds("0 <= amount <= 100")));
  CHECK(covers(covered, parseBounds("10 <= amount <= 90")));
  CHECK(!covers(covered, parseBounds("0 <= amount <= 101")));
  CHECK(!covers(covered, parseBounds("amount >= 0")));
  // Other names are not bound by this one.
  CHECK(covers(covered, parseBounds("0 <= other <= 1; 0 <= amount <= 50")));
}

static void checkStrictness() {
  BoundMap inclusive = parseBounds("0 <= x <= 10");
  CHECK(covers(inclusive, parseBounds("0 < x < 10")));
  CHECK(!covers(parseBounds("0 < x < 10"), inclusive));
}

static void checkUnknownShapeYieldsNothing() {
  BoundMap bounds = parseBounds("the caller must be careful");
  CHECK(bounds.empty());
}

int main() {
  checkCommonShapes();
  checkIntervalShape();
  checkDescriptiveTextIsTolerated();
  checkCoverage();
  checkStrictness();
  checkUnknownShapeYieldsNothing();
  if (failures) {
    llvm::errs() << failures << " domain bound check(s) failed\n";
    return 1;
  }
  llvm::outs() << "domain bound checks passed\n";
  return 0;
}

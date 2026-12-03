// Contradictory entry clauses are a broken specification, not an empty input
// domain: the design reports them as `violated` and names the clauses that
// exclude each other.

#include "core/analysis/Preconditions.h"
#include "core/ir/VeryVeriDialect.h"

#include "mlir/Dialect/Arith/IR/Arith.h"
#include "mlir/Dialect/ControlFlow/IR/ControlFlowOps.h"
#include "mlir/Dialect/Func/IR/FuncOps.h"
#include "mlir/Dialect/SCF/IR/SCF.h"
#include "mlir/IR/BuiltinOps.h"
#include "mlir/IR/MLIRContext.h"
#include "mlir/Parser/Parser.h"
#include "llvm/Support/raw_ostream.h"

using namespace mlir;
using namespace veryveri::analysis;

static int failures = 0;

#define CHECK(condition)                                                       \
  do {                                                                         \
    if (!(condition)) {                                                        \
      llvm::errs() << __FILE__ << ':' << __LINE__ << ": check failed: "        \
                   << #condition << '\n';                                     \
      ++failures;                                                              \
    }                                                                          \
  } while (false)

static PreconditionResult analyze(llvm::StringRef source) {
  MLIRContext context;
  context.loadDialect<arith::ArithDialect, cf::ControlFlowDialect,
                      func::FuncDialect, scf::SCFDialect,
                      veryveri::vv::VeryVeriDialect>();
  auto module = parseSourceString<ModuleOp>(source, &context);
  if (!module) {
    llvm::errs() << "test module does not parse\n" << source << '\n';
    ++failures;
    return {};
  }
  return analyzePreconditions(module->lookupSymbol<func::FuncOp>("f"));
}

static void checkOppositeBounds() {
  PreconditionResult result = analyze(R"mlir(
    func.func @f(%x: !vv.int) {
      %three = vv.int.const 3
      %five = vv.int.const 5
      %lower = vv.cmp %x, %five {predicate = "sge"} : !vv.int, !vv.int
      vv.require %lower {vv.reason = "x >= 5"}
      %upper = vv.cmp %x, %three {predicate = "slt"} : !vv.int, !vv.int
      vv.require %upper {vv.reason = "x < 3"}
      return
    }
  )mlir");
  CHECK(result.contradictions.size() == 1);
  if (!result.contradictions.empty()) {
    CHECK(result.contradictions[0].first == "x >= 5");
    CHECK(result.contradictions[0].second == "x < 3");
  }
}

static void checkStrictBoundsMeetOnlyAtThePoint() {
  // x > 0 and x < 0 cannot both hold; x >= 0 and x <= 0 can (x == 0).
  PreconditionResult strict = analyze(R"mlir(
    func.func @f(%x: !vv.int) {
      %z = vv.int.const 0
      %a = vv.cmp %x, %z {predicate = "sgt"} : !vv.int, !vv.int
      vv.require %a {vv.reason = "x > 0"}
      %b = vv.cmp %x, %z {predicate = "slt"} : !vv.int, !vv.int
      vv.require %b {vv.reason = "x < 0"}
      return
    }
  )mlir");
  CHECK(strict.contradictions.size() == 1);

  PreconditionResult inclusive = analyze(R"mlir(
    func.func @f(%x: !vv.int) {
      %z = vv.int.const 0
      %a = vv.cmp %x, %z {predicate = "sge"} : !vv.int, !vv.int
      vv.require %a {vv.reason = "x >= 0"}
      %b = vv.cmp %x, %z {predicate = "sle"} : !vv.int, !vv.int
      vv.require %b {vv.reason = "x <= 0"}
      return
    }
  )mlir");
  CHECK(inclusive.contradictions.empty());
}

static void checkEqualityAgainstBounds() {
  PreconditionResult different = analyze(R"mlir(
    func.func @f(%x: !vv.int) {
      %one = vv.int.const 1
      %two = vv.int.const 2
      %a = vv.cmp %x, %one {predicate = "eq"} : !vv.int, !vv.int
      vv.require %a {vv.reason = "x == 1"}
      %b = vv.cmp %x, %two {predicate = "eq"} : !vv.int, !vv.int
      vv.require %b {vv.reason = "x == 2"}
      return
    }
  )mlir");
  CHECK(different.contradictions.size() == 1);

  PreconditionResult excluded = analyze(R"mlir(
    func.func @f(%x: !vv.int) {
      %one = vv.int.const 1
      %a = vv.cmp %x, %one {predicate = "eq"} : !vv.int, !vv.int
      vv.require %a {vv.reason = "x == 1"}
      %b = vv.cmp %x, %one {predicate = "ne"} : !vv.int, !vv.int
      vv.require %b {vv.reason = "x != 1"}
      return
    }
  )mlir");
  CHECK(excluded.contradictions.size() == 1);
}

static void checkConsistentBoundsAreNotReported() {
  PreconditionResult result = analyze(R"mlir(
    func.func @f(%x: !vv.int) {
      %z = vv.int.const 0
      %ten = vv.int.const 10
      %a = vv.cmp %x, %z {predicate = "sge"} : !vv.int, !vv.int
      vv.require %a {vv.reason = "x >= 0"}
      %b = vv.cmp %x, %ten {predicate = "sle"} : !vv.int, !vv.int
      vv.require %b {vv.reason = "x <= 10"}
      return
    }
  )mlir");
  CHECK(result.contradictions.empty());
  CHECK(!result.unsatisfiable);
}

static void checkRequireFalse() {
  PreconditionResult result = analyze(R"mlir(
    func.func @f(%x: !vv.int) {
      %false = arith.constant false
      vv.require %false loc("ledger.py":9:5)
      return
    }
  )mlir");
  CHECK(result.unsatisfiable);
  CHECK(result.contradictions.size() == 1);
}

static void checkDomainClausesAreNotCallerContracts() {
  // The divisor's condition belongs to the division; it cannot contradict a
  // caller's contract.
  PreconditionResult result = analyze(R"mlir(
    func.func @f(%x: !vv.int) {
      %z = vv.int.const 0
      %a = vv.cmp %x, %z {predicate = "sgt"} : !vv.int, !vv.int
      vv.require %a {vv.reason = "x > 0"}
      %b = vv.cmp %x, %z {predicate = "slt"} : !vv.int, !vv.int
      vv.require %b {vv.kind = "domain", vv.reason = "divisor < 0"}
      return
    }
  )mlir");
  CHECK(result.contradictions.empty());
}

static void checkDifferentVariablesAreNotCompared() {
  PreconditionResult result = analyze(R"mlir(
    func.func @f(%x: !vv.int, %y: !vv.int) {
      %five = vv.int.const 5
      %z = vv.int.const 0
      %a = vv.cmp %x, %five {predicate = "sge"} : !vv.int, !vv.int
      vv.require %a {vv.reason = "x >= 5"}
      %b = vv.cmp %y, %z {predicate = "slt"} : !vv.int, !vv.int
      vv.require %b {vv.reason = "y < 0"}
      return
    }
  )mlir");
  CHECK(result.contradictions.empty());
}

int main() {
  checkOppositeBounds();
  checkStrictBoundsMeetOnlyAtThePoint();
  checkEqualityAgainstBounds();
  checkConsistentBoundsAreNotReported();
  checkRequireFalse();
  checkDomainClausesAreNotCallerContracts();
  checkDifferentVariablesAreNotCompared();
  if (failures) {
    llvm::errs() << failures << " precondition check(s) failed\n";
    return 1;
  }
  llvm::outs() << "precondition checks passed\n";
  return 0;
}

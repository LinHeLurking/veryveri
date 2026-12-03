// Guard analysis is what turns a source check into `runtime_checked` evidence.
// These cases pin the failure modes the design names: a guard that is missing,
// one that is weaker than the clause, one that only logs, and a function whose
// paths the analysis never saw.

#include "core/analysis/Guards.h"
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

static GuardResult analyze(llvm::StringRef source) {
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
  auto function = module->lookupSymbol<func::FuncOp>("f");
  if (!function) {
    llvm::errs() << "test module has no @f\n";
    ++failures;
    return {};
  }
  return analyzeGuards(function);
}

static bool confirmed(const GuardResult &result) { return result.confirmed; }

static void checkFullyGuarded() {
  GuardResult result = analyze(R"mlir(
    func.func @f(%a: !vv.int, %b: !vv.int) -> !vv.int {
      %z = vv.int.const 0
      %ge = vv.cmp %a, %z {predicate = "sge"} : !vv.int, !vv.int
      vv.require %ge
      vv.guard %ge {kind = "entry", failure = "raise"}
      %r = vv.add %a, %b : !vv.int
      %ok = vv.cmp %r, %z {predicate = "sge"} : !vv.int, !vv.int
      vv.ensure %ok result %r : !vv.int
      vv.guard %ok {kind = "exit", failure = "raise"}
      return %r : !vv.int
    }
  )mlir");
  CHECK(confirmed(result));
  CHECK(result.findings.size() == 2);
  CHECK(result.gaps.empty());
}

static void checkMissingEntryGuard() {
  GuardResult result = analyze(R"mlir(
    func.func @f(%a: !vv.int) -> !vv.int {
      %z = vv.int.const 0
      %ge = vv.cmp %a, %z {predicate = "sge"} : !vv.int, !vv.int
      vv.require %ge
      %ok = vv.cmp %a, %z {predicate = "sge"} : !vv.int, !vv.int
      vv.ensure %ok result %a : !vv.int
      vv.guard %ok {kind = "exit", failure = "raise"}
      return %a : !vv.int
    }
  )mlir");
  CHECK(!confirmed(result));
  CHECK(!result.findings.empty());
  CHECK(result.findings[0].verdict == GuardVerdict::Missing);
}

static void checkWeakerGuard() {
  GuardResult result = analyze(R"mlir(
    func.func @f(%a: !vv.int) -> !vv.int {
      %z = vv.int.const 0
      %ge = vv.cmp %a, %z {predicate = "sge"} : !vv.int, !vv.int
      vv.require %ge
      %gt = vv.cmp %a, %z {predicate = "sgt"} : !vv.int, !vv.int
      vv.guard %gt {kind = "entry", failure = "raise"}
      %ok = vv.cmp %a, %z {predicate = "sge"} : !vv.int, !vv.int
      vv.ensure %ok result %a : !vv.int
      vv.guard %ok {kind = "exit", failure = "raise"}
      return %a : !vv.int
    }
  )mlir");
  CHECK(!confirmed(result));
  CHECK(result.findings[0].verdict == GuardVerdict::Weaker);
}

static void checkLoggingGuardDoesNotCount() {
  GuardResult result = analyze(R"mlir(
    func.func @f(%a: !vv.int) -> !vv.int {
      %z = vv.int.const 0
      %ge = vv.cmp %a, %z {predicate = "sge"} : !vv.int, !vv.int
      vv.require %ge
      vv.guard %ge {kind = "entry", failure = "log"}
      %ok = vv.cmp %a, %z {predicate = "sge"} : !vv.int, !vv.int
      vv.ensure %ok result %a : !vv.int
      vv.guard %ok {kind = "exit", failure = "raise"}
      return %a : !vv.int
    }
  )mlir");
  CHECK(!confirmed(result));
  CHECK(result.findings[0].verdict == GuardVerdict::NotRefusing);
}

static void checkEveryReturnNeedsAGuard() {
  GuardResult result = analyze(R"mlir(
    func.func @f(%a: !vv.int, %b: !vv.int) -> !vv.int {
      %z = vv.int.const 0
      %ge = vv.cmp %a, %z {predicate = "sge"} : !vv.int, !vv.int
      vv.require %ge
      vv.guard %ge {kind = "entry", failure = "raise"}
      %r = vv.add %a, %b : !vv.int
      %ok = vv.cmp %r, %z {predicate = "sge"} : !vv.int, !vv.int
      vv.ensure %ok result %r : !vv.int
      cf.cond_br %ge, ^guarded, ^bare
    ^guarded:
      vv.guard %ok {kind = "exit", failure = "raise"}
      return %r : !vv.int
    ^bare:
      return %r : !vv.int
    }
  )mlir");
  CHECK(!confirmed(result));
  CHECK(result.findings.size() == 2);
  CHECK(result.findings[1].verdict == GuardVerdict::Missing);
  CHECK(result.findings[1].reason.find("1 of 2") != std::string::npos);
}

static void checkUnmodelledConstructIsAGap() {
  GuardResult result = analyze(R"mlir(
    func.func @f(%a: !vv.int) -> !vv.int {
      %z = vv.int.const 0
      %ge = vv.cmp %a, %z {predicate = "sge"} : !vv.int, !vv.int
      vv.require %ge
      vv.guard %ge {kind = "entry", failure = "raise"}
      %gap = vv.unsupported {what = "loop"} : !vv.unknown
      %ok = vv.cmp %a, %z {predicate = "sge"} : !vv.int, !vv.int
      vv.ensure %ok result %a : !vv.int
      vv.guard %ok {kind = "exit", failure = "raise"}
      return %a : !vv.int
    }
  )mlir");
  CHECK(!confirmed(result));
  CHECK(result.gaps.size() == 1);
  CHECK(result.gaps[0].find("loop") != std::string::npos);
}

static void checkConjunctionIsStronger() {
  // A guard that establishes `a >= 0 && b >= 0` also establishes `a >= 0`:
  // conjunctions are flattened, so the clause is found among the conjuncts.
  GuardResult result = analyze(R"mlir(
    func.func @f(%a: !vv.int, %b: !vv.int) -> !vv.int {
      %z = vv.int.const 0
      %gea = vv.cmp %a, %z {predicate = "sge"} : !vv.int, !vv.int
      %geb = vv.cmp %b, %z {predicate = "sge"} : !vv.int, !vv.int
      %both = arith.andi %gea, %geb : i1
      vv.require %gea
      vv.guard %both {kind = "entry", failure = "raise"}
      %r = vv.add %a, %b : !vv.int
      %ok = vv.cmp %r, %z {predicate = "sge"} : !vv.int, !vv.int
      vv.ensure %ok result %r : !vv.int
      vv.guard %ok {kind = "exit", failure = "raise"}
      return %r : !vv.int
    }
  )mlir");
  CHECK(confirmed(result));
}

static void checkEffectBeforeGuardIsNotEvidence() {
  GuardResult result = analyze(R"mlir(
    func.func @f(%a: !vv.int) -> !vv.int {
      %z = vv.int.const 0
      %ge = vv.cmp %a, %z {predicate = "sge"} : !vv.int, !vv.int
      vv.require %ge
      %x = vv.opaque_call "sys.read"( ) : () -> (!vv.int)
      vv.guard %ge {kind = "entry", failure = "raise"}
      %ok = vv.cmp %a, %z {predicate = "sge"} : !vv.int, !vv.int
      vv.ensure %ok result %a : !vv.int
      vv.guard %ok {kind = "exit", failure = "raise"}
      return %a : !vv.int
    }
  )mlir");
  CHECK(!confirmed(result));
  CHECK(result.findings[0].verdict == GuardVerdict::Unsupported);
  CHECK(result.findings[0].reason.find("observable effect") != std::string::npos);
}

static void checkLoggingEntryWithGoodExit() {
  GuardResult result = analyze(R"mlir(
    func.func @f(%a: !vv.int) -> !vv.int {
      %z = vv.int.const 0
      %ge = vv.cmp %a, %z {predicate = "sge"} : !vv.int, !vv.int
      vv.require %ge
      vv.guard %ge {kind = "entry", failure = "log"} loc("q.py":8:5)
      %ok = vv.cmp %a, %z {predicate = "sge"} : !vv.int, !vv.int
      vv.ensure %ok result %a : !vv.int loc("q.py":12:5)
      vv.guard %ok {kind = "exit", failure = "raise"} loc("q.py":12:5)
      return %a : !vv.int
    }
  )mlir");
  CHECK(!confirmed(result));
  CHECK(result.findings.size() == 2);
  CHECK(result.findings[0].kind == "entry");
  CHECK(result.findings[0].verdict == GuardVerdict::NotRefusing);
  CHECK(result.findings[1].kind == "exit");
  CHECK(result.findings[1].verdict == GuardVerdict::Confirmed);
}

static void checkDomainObligationIsAPremiseNotAClause() {
  // A definedness condition (division by zero here) is not an interface
  // contract: a guard does not discharge it, and it must not block the level by
  // pretending to be a clause the caller has to guarantee.
  GuardResult result = analyze(R"mlir(
    func.func @f(%a: !vv.int, %b: !vv.int) -> !vv.int {
      %z = vv.int.const 0
      %ge = vv.cmp %a, %z {predicate = "sge"} : !vv.int, !vv.int
      vv.require %ge
      vv.guard %ge {kind = "entry", failure = "raise"}
      %nonzero = vv.cmp %b, %z {predicate = "ne"} : !vv.int, !vv.int
      vv.require %nonzero {vv.kind = "domain", vv.reason = "divisor is nonzero"}
      %q = vv.div %a, %b : !vv.int
      %ok = vv.cmp %q, %z {predicate = "sge"} : !vv.int, !vv.int
      vv.ensure %ok result %q : !vv.int
      vv.guard %ok {kind = "exit", failure = "raise"}
      return %q : !vv.int
    }
  )mlir");
  CHECK(confirmed(result));
  CHECK(result.domainObligations.size() == 1);
  CHECK(result.domainObligations[0].find("divisor is nonzero") !=
        std::string::npos);
  CHECK(result.findings.size() == 2);
}

int main() {
  checkFullyGuarded();
  checkMissingEntryGuard();
  checkWeakerGuard();
  checkLoggingGuardDoesNotCount();
  checkEveryReturnNeedsAGuard();
  checkUnmodelledConstructIsAGap();
  checkConjunctionIsStronger();
  checkEffectBeforeGuardIsNotEvidence();
  checkLoggingEntryWithGoodExit();
  checkDomainObligationIsAPremiseNotAClause();
  if (failures) {
    llvm::errs() << failures << " guard check(s) failed\n";
    return 1;
  }
  llvm::outs() << "guard checks passed\n";
  return 0;
}

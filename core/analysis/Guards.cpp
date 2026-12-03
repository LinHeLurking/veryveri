//===- Guards.cpp - runtime_checked evidence from source guards ----------===//

#include "core/analysis/Guards.h"

#include "core/ir/VeryVeriOps.h"

#include "mlir/Dialect/Arith/IR/Arith.h"
#include "mlir/Dialect/ControlFlow/IR/ControlFlowOps.h"
#include "mlir/Dialect/Func/IR/FuncOps.h"
#include "mlir/Dialect/SCF/IR/SCF.h"
#include "mlir/IR/BuiltinAttributes.h"
#include "mlir/Interfaces/SideEffectInterfaces.h"

#include <algorithm>

using namespace mlir;
using namespace mlir::func;
using namespace veryveri::vv;
using namespace veryveri::analysis;

StringRef veryveri::analysis::toString(GuardVerdict verdict) {
  switch (verdict) {
  case GuardVerdict::Confirmed:
    return "confirmed";
  case GuardVerdict::Missing:
    return "missing";
  case GuardVerdict::Weaker:
    return "weaker";
  case GuardVerdict::NotRefusing:
    return "not_refusing";
  case GuardVerdict::Unsupported:
    return "unsupported";
  }
  llvm_unreachable("covered guard verdict");
}

/// Collects the conjuncts of a condition.  `arith.andi` chains are flattened so
/// that a guard written as `P && Q` can be compared with a clause `P`.
static void collectConjuncts(Value condition, SmallVectorImpl<Value> &atoms) {
  if (auto andOp = condition.getDefiningOp<arith::AndIOp>()) {
    collectConjuncts(andOp.getLhs(), atoms);
    collectConjuncts(andOp.getRhs(), atoms);
    return;
  }
  atoms.push_back(condition);
}

bool veryveri::analysis::implies(Value guard, Value clause) {
  SmallVector<Value> guardAtoms;
  collectConjuncts(guard, guardAtoms);
  SmallVector<Value> clauseAtoms;
  collectConjuncts(clause, clauseAtoms);

  // The clause holds when every conjunct of the clause is established by the
  // guard.  Identity is the only relation used here: no rewriting, no solver.
  for (Value atom : clauseAtoms) {
    bool found = false;
    for (Value candidate : guardAtoms) {
      if (candidate == atom) {
        found = true;
        break;
      }
    }
    if (!found)
      return false;
  }
  return true;
}

/// A clause is observable at a source position; the analysis reports it there.
static SourceRange rangeOf(Operation *operation) {
  SourceRange range;
  if (auto fileLoc = dyn_cast<FileLineColLoc>(operation->getLoc())) {
    range.file = fileLoc.getFilename().str();
    range.startLine = fileLoc.getLine();
    range.startColumn = fileLoc.getColumn();
    range.endLine = fileLoc.getLine();
    range.endColumn = fileLoc.getColumn();
  } else if (auto fused = dyn_cast<FusedLoc>(operation->getLoc())) {
    for (Location nested : fused.getLocations())
      if (auto fileLoc = dyn_cast<FileLineColLoc>(nested)) {
        range.file = fileLoc.getFilename().str();
        range.startLine = fileLoc.getLine();
        range.startColumn = fileLoc.getColumn();
        range.endLine = fileLoc.getLine();
        range.endColumn = fileLoc.getColumn();
        break;
      }
  }
  return range;
}

/// True when the operation can be observed from outside the function or reads
/// state a caller could change: a guard must precede such an operation.
static bool hasObservableEffect(Operation *operation) {
  if (isa<FuncOp, ReturnOp, scf::YieldOp>(operation))
    return false;
  if (isa<GuardOp, ObserveOp, RequireOp, EnsureOp, SnapshotOp, OldOp>(operation))
    return false;
  if (auto effects = dyn_cast<MemoryEffectOpInterface>(operation))
    return effects.hasEffect<MemoryEffects::Write>() ||
           effects.hasEffect<MemoryEffects::Read>();
  // An operation without an effect interface is treated as observable: the
  // analysis does not know enough to let it run before the guard.
  return !isMemoryEffectFree(operation);
}

/// Finds the guard that protects `clause`, or explains why there is none.
static GuardFinding checkClause(FuncOp function, Operation *clause,
                                StringRef kind, Value condition) {
  GuardFinding finding;
  finding.kind = kind.str();
  finding.location = rangeOf(clause);
  if (auto text = clause->getAttrOfType<StringAttr>("vv.reason"))
    finding.clause = text.getValue().str();
  else if (auto text = clause->getAttrOfType<StringAttr>("vv.predicate"))
    finding.clause = text.getValue().str();

  // A guard inside another region is not followed: that path is reported as
  // unsupported, never silently credited.
  SmallVector<GuardOp> guards;
  bool nested = false;
  function.walk([&](GuardOp guard) {
    if (guard.getKind() != kind)
      return;
    if (guard->getParentRegion() != function.getBody()) {
      nested = true;
      return;
    }
    guards.push_back(guard);
  });
  if (nested) {
    finding.verdict = GuardVerdict::Unsupported;
    finding.reason = "a guard of this kind appears inside a nested region, "
                     "which the analysis does not follow";
    return finding;
  }

  if (guards.empty()) {
    finding.verdict = GuardVerdict::Missing;
    finding.reason = "no " + kind.str() + " guard exists on the analysed paths";
    return finding;
  }

  // `best` keeps the clause identity while it records the strongest reason the
  // clause is not confirmed, so a report can always say which clause it is.
  GuardFinding best = finding;
  best.verdict = GuardVerdict::Missing;
  best.reason = "no guard of this kind establishes the clause";

  for (GuardOp guard : guards) {
    if (guard.getFailure() == "log") {
      // It runs, but it does not refuse; record it and keep looking for one
      // that does.
      if (best.verdict != GuardVerdict::Unsupported &&
          best.verdict != GuardVerdict::NotRefusing) {
        best.verdict = GuardVerdict::NotRefusing;
        best.reason = "the guard logs and continues, so it does not refuse the "
                      "bad value";
        best.location = rangeOf(guard);
      }
      continue;
    }
    if (!isa<IntegerType>(guard.getCondition().getType()) ||
        !isMemoryEffectFree(guard)) {
      best.verdict = GuardVerdict::Unsupported;
      best.reason = !isa<IntegerType>(guard.getCondition().getType())
                        ? "the guard condition is not a boolean"
                        : "the guard expression has effects";
      best.location = rangeOf(guard);
      continue;
    }
    if (implies(guard.getCondition(), condition)) {
      finding.verdict = GuardVerdict::Confirmed;
      finding.location = rangeOf(guard);
      finding.reason = "the guard refuses a bad value and establishes the "
                       "clause on every analysed path";
      return finding;
    }
    if (best.verdict == GuardVerdict::Missing) {
      best.verdict = GuardVerdict::Weaker;
      best.reason = "the guard condition does not establish the clause";
      best.location = rangeOf(guard);
    }
  }
  return best;
}

/// Entry clauses must be protected before the function does anything a caller
/// can observe; exit clauses must protect the return value itself.
static bool guardPrecedesEffects(FuncOp function, GuardOp guard) {
  bool foundGuard = false;
  bool effectBefore = false;
  for (Block &block : function.getBody())
    for (Operation &operation : block) {
      if (&operation == guard.getOperation()) {
        foundGuard = true;
        continue;
      }
      if (!foundGuard && hasObservableEffect(&operation))
        effectBefore = true;
    }
  return foundGuard && !effectBefore;
}

GuardResult veryveri::analysis::analyzeGuards(FuncOp function) {
  GuardResult result;

  // A construct the frontend could not model is a hole in path completeness:
  // the level may not be claimed over paths the analysis never saw.
  function.walk([&](UnsupportedOp gap) {
    SourceRange range = rangeOf(gap);
    std::string what = gap.getWhat().str();
    result.gaps.push_back(
        what + " at " +
        (range.file.empty() ? function.getSymName().str()
                            : range.file + ":" + std::to_string(range.startLine)));
  });

  SmallVector<Operation *> entryClauses;
  SmallVector<Operation *> exitClauses;
  function.walk([&](Operation *operation) {
    if (auto require = dyn_cast<RequireOp>(operation)) {
      // A definedness condition belongs to the operation that needs it (a
      // division's divisor, an addition's overflow bound), not to the
      // interface: it is reported as a premise, not turned into a caller
      // obligation a guard would have to establish.
      if (require->getAttrOfType<StringAttr>("vv.kind") ==
          StringAttr::get(operation->getContext(), "domain")) {
        SourceRange range = rangeOf(require);
        std::string text = "definedness: ";
        if (auto reason = require->getAttrOfType<StringAttr>("vv.reason"))
          text += reason.getValue().str();
        else
          text += "an operation on this path requires a condition";
        if (!range.file.empty())
          text += " (" + range.file + ":" + std::to_string(range.startLine) +
                  ")";
        text += " — not discharged by an interface guard";
        result.domainObligations.push_back(text);
        return;
      }
      entryClauses.push_back(require);
    }
    else if (auto ensure = dyn_cast<EnsureOp>(operation)) {
      StringRef on = ensure.getOn();
      if (on == "return" || on == "exit")
        exitClauses.push_back(ensure);
    }
  });

  for (Operation *clause : entryClauses) {
    Value condition = cast<RequireOp>(clause).getCondition();
    GuardFinding finding = checkClause(function, clause, "entry", condition);
    if (finding.verdict == GuardVerdict::Confirmed) {
      // The guard also has to come before anything observable.
      GuardOp guard;
      function.walk([&](GuardOp candidate) {
        if (candidate.getKind() == "entry" && !guard &&
            implies(candidate.getCondition(), condition))
          guard = candidate;
      });
      if (guard && !guardPrecedesEffects(function, guard)) {
        finding.verdict = GuardVerdict::Unsupported;
        finding.reason =
            "the function performs an observable effect before the guard";
        finding.location = rangeOf(guard);
      }
    }
    result.findings.push_back(finding);
  }

  for (Operation *clause : exitClauses) {
    auto ensure = cast<EnsureOp>(clause);
    GuardFinding finding =
        checkClause(function, clause, "exit", ensure.getCondition());
    if (finding.verdict == GuardVerdict::Confirmed) {
      // Every normal return must be preceded by an exit guard that establishes
      // the clause: one guarded return does not protect the others.
      unsigned returns = 0;
      unsigned guardedReturns = 0;
      function.walk([&](ReturnOp ret) {
        ++returns;
        Operation *previous = ret->getPrevNode();
        while (previous && isa<ObserveOp>(previous))
          previous = previous->getPrevNode();
        if (auto guard = previous ? dyn_cast<GuardOp>(previous) : nullptr)
          if (guard.getKind() == "exit" &&
              implies(guard.getCondition(), ensure.getCondition()))
            ++guardedReturns;
      });
      if (returns == 0 || guardedReturns != returns) {
        finding.verdict = GuardVerdict::Missing;
        finding.reason = "only " + std::to_string(guardedReturns) + " of " +
                         std::to_string(returns) +
                         " normal return paths are protected by an exit guard";
      }
    }
    result.findings.push_back(finding);
  }

  // A function with no clauses has nothing to confirm; that is not evidence.
  bool allConfirmed = !result.findings.empty() && result.gaps.empty();
  for (const GuardFinding &finding : result.findings)
    allConfirmed &= finding.verdict == GuardVerdict::Confirmed;
  result.confirmed = allConfirmed;
  return result;
}

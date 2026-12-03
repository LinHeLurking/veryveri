//===- CallSites.cpp ------------------------------------------------------===//

#include "core/proofs/CallSites.h"

#include "core/ir/VeryVeriOps.h"

#include "mlir/Dialect/Arith/IR/Arith.h"
#include "mlir/IR/BuiltinAttributes.h"
#include "mlir/IR/BuiltinOps.h"
#include "mlir/Dialect/ControlFlow/IR/ControlFlowOps.h"
#include "mlir/IR/Dominance.h"
#include "mlir/IR/SymbolTable.h"

#include <llvm/ADT/DenseMap.h>

using namespace mlir;
using namespace mlir::func;
using namespace veryveri::vv;
using namespace veryveri::proofs;

namespace {

/// The conjuncts of a condition, with `arith.andi` flattened.
void collectConjuncts(Value condition, SmallVectorImpl<Value> &atoms) {
  if (auto andOp = condition.getDefiningOp<arith::AndIOp>()) {
    collectConjuncts(andOp.getLhs(), atoms);
    collectConjuncts(andOp.getRhs(), atoms);
    return;
  }
  atoms.push_back(condition);
}

/// True when `atom` has the same shape as `candidate` once the callee's
/// parameters are replaced by the call's arguments.  Only the shapes the
/// frontends emit for a clause are compared: a comparison of one value with a
/// constant, and a bare value.
/// True when two values mean the same thing to the proof: the same value, or
/// two literals with the same content.  Two `vv.int.const 0` values are one
/// number, and comparing them by identity would report a premise the caller
/// does establish as missing.
bool sameValue(Value left, Value right) {
  if (left == right)
    return true;
  if (auto a = left.getDefiningOp<IntConstantOp>())
    if (auto b = right.getDefiningOp<IntConstantOp>())
      return a.getValue() == b.getValue();
  if (auto a = left.getDefiningOp<StringConstantOp>())
    if (auto b = right.getDefiningOp<StringConstantOp>())
      return a.getValue() == b.getValue();
  return false;
}

/// A fact in the caller's own values: either `lhs <predicate> rhs` or a bare
/// value used as a condition.
struct Atom {
  std::string predicate;
  Value lhs;
  Value rhs;
  bool bare = false;
  /// Set when the fact is the *negation* of the condition: the else-edge of a
  /// two-way branch establishes exactly that.
  bool negated = false;
};

Atom toAtom(Value condition, const llvm::DenseMap<Value, Value> &substitution) {
  auto substitute = [&](Value value) {
    auto found = substitution.find(value);
    return found == substitution.end() ? value : found->second;
  };
  Atom atom;
  if (auto cmp = condition.getDefiningOp<CmpOp>()) {
    atom.predicate = cmp.getPredicate().str();
    atom.lhs = substitute(cmp.getLhs());
    atom.rhs = substitute(cmp.getRhs());
    return atom;
  }
  atom.bare = true;
  atom.lhs = substitute(condition);
  return atom;
}

bool sameAtom(const Atom &left, const Atom &right) {
  if (left.bare != right.bare || left.negated != right.negated)
    return false;
  if (left.bare)
    return sameValue(left.lhs, right.lhs);
  return left.predicate == right.predicate &&
         sameValue(left.lhs, right.lhs) && sameValue(left.rhs, right.rhs);
}

std::string render(Value value) {
  std::string text;
  llvm::raw_string_ostream stream(text);
  value.printAsOperand(stream, OpPrintingFlags());
  return stream.str();
}

std::string renderClause(Operation *clause) {
  if (auto reason = clause->getAttrOfType<StringAttr>("vv.reason"))
    return reason.getValue().str();
  if (auto text = dyn_cast<RequireOp>(clause))
    return "require " + render(text.getCondition());
  if (auto ensure = dyn_cast<EnsureOp>(clause)) {
    if (auto predicate = ensure->getAttrOfType<StringAttr>("vv.predicate"))
      return predicate.getValue().str();
    return "ensure " + render(ensure.getCondition());
  }
  return "clause";
}

} // namespace

std::vector<CallSiteFact> veryveri::proofs::analyzeCallSites(FuncOp caller) {
  std::vector<CallSiteFact> facts;
  SymbolTableCollection tables;
  ModuleOp module = caller->getParentOfType<ModuleOp>();
  if (!module)
    return facts;

  // What the caller itself guarantees on entry.  Later rounds may widen this
  // to branch conditions; today it is the caller's own entry clauses, which is
  // what an inlined proof would get for free as hypotheses.
  SmallVector<Atom> callerAtoms;
  for (Operation &operation : caller.getBody().front()) {
    auto require = dyn_cast<RequireOp>(&operation);
    if (!require)
      continue;
    if (require->getAttrOfType<StringAttr>("vv.kind") ==
        StringAttr::get(caller.getContext(), "domain"))
      continue;
    SmallVector<Value> conjuncts;
    collectConjuncts(require.getCondition(), conjuncts);
    for (Value conjunct : conjuncts)
      callerAtoms.push_back(toAtom(conjunct, {}));
  }

  // Calls are walked in program order, and every guarantee an earlier call
  // established becomes a fact later calls may rely on: that is what makes a
  // chain of two calls composable without asking the checker to inline both.
  caller.walk([&](::veryveri::vv::CallOp call) {
    auto callee =
        tables.lookupNearestSymbolFrom<FuncOp>(call, call.getCalleeAttr());
    if (!callee || callee.isExternal())
      return;

    Block &calleeEntry = callee.getBody().front();
    if (calleeEntry.getNumArguments() != call.getNumOperands())
      return;

    llvm::DenseMap<Value, Value> substitution;
    for (auto [parameter, argument] :
         llvm::zip(calleeEntry.getArguments(), call.getOperands()))
      substitution[parameter] = argument;

    CallSiteFact fact;
    fact.callee = callee.getSymName().str();
    if (auto file = dyn_cast<FileLineColLoc>(call.getLoc())) {
      fact.line = file.getLine();
      fact.column = file.getColumn();
    }

    // Facts the path to this call establishes: the caller's own clauses plus
    // the branch conditions of every two-way edge whose taken side dominates
    // the call.  A condition is only a fact when exactly one side can reach
    // the call; otherwise the path is not determined.
    SmallVector<Atom> pathAtoms(callerAtoms.begin(), callerAtoms.end());
    {
      DominanceInfo dominance(caller);
      Block *callBlock = call->getBlock();
      SmallVector<Block *> blocks;
      for (Block &block : caller.getBody())
        blocks.push_back(&block);
      for (Block *block : blocks) {
        if (!dominance.dominates(block, callBlock))
          continue;
        for (Operation &operation : *block) {
          if (auto require = dyn_cast<RequireOp>(&operation)) {
            if (require->getAttrOfType<StringAttr>("vv.kind") ==
                StringAttr::get(caller.getContext(), "domain"))
              continue;
            SmallVector<Value> conjuncts;
            collectConjuncts(require.getCondition(), conjuncts);
            for (Value conjunct : conjuncts)
              pathAtoms.push_back(toAtom(conjunct, {}));
            continue;
          }
          auto branch = dyn_cast<cf::CondBranchOp>(&operation);
          if (!branch)
            continue;
          bool thenReaches = dominance.dominates(branch.getTrueDest(), callBlock);
          bool elseReaches =
              dominance.dominates(branch.getFalseDest(), callBlock);
          if (thenReaches == elseReaches)
            continue; // both or neither: the edge does not decide the path
          Atom atom = toAtom(branch.getCondition(), {});
          atom.negated = elseReaches;
          pathAtoms.push_back(atom);
        }
      }
    }

    bool allEstablished = true;
    for (Operation &operation : calleeEntry) {
      auto require = dyn_cast<RequireOp>(&operation);
      if (!require)
        continue;
      if (require->getAttrOfType<StringAttr>("vv.kind") ==
          StringAttr::get(caller.getContext(), "domain"))
        continue;

      fact.premises.push_back(renderClause(require.getOperation()));
      SmallVector<Value> clauseAtoms;
      collectConjuncts(require.getCondition(), clauseAtoms);
      for (Value atom : clauseAtoms) {
        Atom wanted = toAtom(atom, substitution);
        bool found = false;
        for (const Atom &candidate : pathAtoms)
          if (sameAtom(wanted, candidate)) {
            found = true;
            break;
          }
        if (!found) {
          allEstablished = false;
          if (fact.reason.empty())
            fact.reason = "the caller does not establish `" +
                          renderClause(require.getOperation()) +
                          "` before the call";
        }
      }
    }

    // What the callee promises on a normal return, in the caller's values.
    for (Operation &operation : calleeEntry) {
      auto ensure = dyn_cast<EnsureOp>(&operation);
      if (!ensure)
        continue;
      if (ensure.getOn() != "return")
        continue;
      fact.guarantees.push_back(renderClause(ensure.getOperation()));
      // The clause talks about the callee's result, which at this call is the
      // call's own result value.
      llvm::DenseMap<Value, Value> withResult = substitution;
      if (ensure.getResult() && call.getNumResults() == 1)
        withResult[ensure.getResult()] = call.getResult(0);
      SmallVector<Value> clauseAtoms;
      collectConjuncts(ensure.getCondition(), clauseAtoms);
      for (Value atom : clauseAtoms)
        callerAtoms.push_back(toAtom(atom, withResult));
    }

    if (fact.premises.empty() && fact.guarantees.empty())
      return; // nothing was demanded and nothing promised
    fact.established = allEstablished;
    facts.push_back(std::move(fact));
  });

  return facts;
}

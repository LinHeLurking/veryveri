//===- CallSites.cpp ------------------------------------------------------===//

#include "core/proofs/CallSites.h"

#include "core/ir/VeryVeriOps.h"

#include "mlir/Dialect/Arith/IR/Arith.h"
#include "mlir/IR/BuiltinAttributes.h"
#include "mlir/IR/BuiltinOps.h"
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

bool sameAtom(Value atom, Value candidate,
              const llvm::DenseMap<Value, Value> &substitution) {
  auto substitute = [&](Value value) {
    auto found = substitution.find(value);
    return found == substitution.end() ? value : found->second;
  };

  auto left = atom.getDefiningOp<CmpOp>();
  auto right = candidate.getDefiningOp<CmpOp>();
  if (static_cast<bool>(left) != static_cast<bool>(right))
    return false;
  if (!left)
    return sameValue(substitute(atom), candidate);
  return left.getPredicate() == right.getPredicate() &&
         sameValue(substitute(left.getLhs()), right.getLhs()) &&
         sameValue(substitute(left.getRhs()), right.getRhs());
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
  return "entry condition";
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
  SmallVector<Value> callerAtoms;
  for (Operation &operation : caller.getBody().front()) {
    auto require = dyn_cast<RequireOp>(&operation);
    if (!require)
      continue;
    if (require->getAttrOfType<StringAttr>("vv.kind") ==
        StringAttr::get(caller.getContext(), "domain"))
      continue;
    collectConjuncts(require.getCondition(), callerAtoms);
  }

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
        bool found = false;
        for (Value candidate : callerAtoms)
          if (sameAtom(atom, candidate, substitution)) {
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

    if (fact.premises.empty())
      return; // nothing was demanded; not a call-site fact
    fact.established = allEstablished;
    facts.push_back(std::move(fact));
  });

  return facts;
}

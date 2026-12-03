//===- CallSites.h - what a call needs from the path that reaches it -*- C++ -*-===//
//
// A callee's contract is a promise in terms of its own parameters: "given
// `amount >= 0`, the result is non-negative".  At a call site those parameters
// are the actual arguments, so the promise only applies when the caller has
// established the substituted condition on the path that reaches the call.
//
// This pass answers the first half of that question without asking the checker
// to do anything new: for every direct call to a function defined in the same
// module, take that function's entry clauses, substitute the call's operands,
// and report whether the caller's own entry clauses already establish the
// result.  A missing premise is reported as such — never assumed, and never
// silently dropped.
//
//===----------------------------------------------------------------------===//

#ifndef VERYVERI_CORE_PROOFS_CALL_SITES_H
#define VERYVERI_CORE_PROOFS_CALL_SITES_H

#include "mlir/Dialect/Func/IR/FuncOps.h"

#include <string>
#include <vector>

namespace veryveri::proofs {

/// One call and what it demands of the caller.
struct CallSiteFact {
  std::string callee;
  unsigned line = 0;
  unsigned column = 0;
  /// The callee's entry conditions with the call's arguments substituted, one
  /// rendering per clause.
  std::vector<std::string> premises;
  /// What the callee promises about its result, with the call's arguments and
  /// the callee's result substituted: facts a later call in the same function
  /// may stand on.
  std::vector<std::string> guarantees;
  /// True when every substituted premise is established by the caller's own
  /// entry clauses — or by a guarantee of an earlier call.
  bool established = false;
  /// Why the premise is not established, when it is not.
  std::string reason;
};

/// Examines the direct calls of `caller` to functions defined in the same
/// module.  Calls to functions without a body, and calls whose premises this
/// pass cannot express, produce no fact rather than a guessed one.
std::vector<CallSiteFact> analyzeCallSites(mlir::func::FuncOp caller);

} // namespace veryveri::proofs

#endif // VERYVERI_CORE_PROOFS_CALL_SITES_H

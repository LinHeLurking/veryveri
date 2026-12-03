//===- Preconditions.h - contradictory entry clauses --------------*- C++ -*-===//
//
// The design is explicit that contradictory `require` clauses are a violation,
// not an empty input domain: "合取后的 require 矛盾时直接报 violated，关联产生
// 矛盾的各条约束".  A property whose premises cannot hold together says nothing
// about the implementation, and reporting `unknown` would hide that the
// specification itself is broken.
//
// The check works on the shape the clauses have in the IR: comparisons of one
// value against integer bounds.  It does not attempt general reasoning — a
// contradiction it cannot see stays unseen, and no contradiction is invented.
//
//===----------------------------------------------------------------------===//

#ifndef VERYVERI_CORE_ANALYSIS_PRECONDITIONS_H
#define VERYVERI_CORE_ANALYSIS_PRECONDITIONS_H

#include "core/ir/VeryVeriOps.h"

#include "mlir/Dialect/Func/IR/FuncOps.h"
#include "mlir/IR/BuiltinOps.h"

#include <string>
#include <vector>

namespace veryveri::analysis {

/// One pair of clauses that cannot hold at the same time.
struct Contradiction {
  std::string first;
  std::string second;
  std::string reason;
  unsigned firstLine = 0;
  unsigned secondLine = 0;
};

struct PreconditionResult {
  std::vector<Contradiction> contradictions;
  /// True when `require false` is itself one of the clauses.
  bool unsatisfiable = false;
};

/// Looks for entry clauses that exclude each other.
PreconditionResult analyzePreconditions(mlir::func::FuncOp function);

} // namespace veryveri::analysis

#endif // VERYVERI_CORE_ANALYSIS_PRECONDITIONS_H

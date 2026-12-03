//===- Preconditions.cpp - contradictory entry clauses ------------------===//

#include "core/analysis/Preconditions.h"

#include "mlir/Dialect/Arith/IR/Arith.h"
#include "mlir/Dialect/Func/IR/FuncOps.h"
#include "mlir/IR/BuiltinAttributes.h"

#include <optional>

using namespace mlir;
using namespace mlir::func;
using namespace veryveri::vv;
using namespace veryveri::analysis;

namespace {

/// A comparison of one value against an integer constant, read as a bound.
struct Bound {
  Value variable;
  enum class Kind { LowerInclusive, LowerStrict, UpperInclusive, UpperStrict,
                    Equal, NotEqual } kind = Kind::LowerInclusive;
  int64_t constant = 0;
  Operation *source = nullptr;
  std::string text;
  unsigned line = 0;
};

int64_t intLiteral(Value value, bool &ok) {
  ok = false;
  auto constant = value.getDefiningOp<IntConstantOp>();
  if (!constant)
    return 0;
  StringRef text = constant.getValue();
  if (text.empty())
    return 0;
  int64_t result = 0;
  if (text.getAsInteger(10, result))
    return 0;
  ok = true;
  return result;
}

/// Recognises `v < const`, `const < v`, `v == const`, ... as a bound on `v`.
std::optional<Bound> readBound(Value condition) {
  auto cmp = condition.getDefiningOp<CmpOp>();
  if (!cmp)
    return std::nullopt;

  bool leftIsConstant = false;
  bool rightIsConstant = false;
  int64_t left = intLiteral(cmp.getLhs(), leftIsConstant);
  int64_t right = intLiteral(cmp.getRhs(), rightIsConstant);

  Bound bound;
  bound.source = cmp.getOperation();
  if (auto reason = cmp->getAttrOfType<StringAttr>("vv.reason"))
    bound.text = reason.getValue().str();

  StringRef predicate = cmp.getPredicate();
  if (rightIsConstant && !leftIsConstant) {
    bound.variable = cmp.getLhs();
    bound.constant = right;
    if (predicate == "slt")
      bound.kind = Bound::Kind::UpperStrict;
    else if (predicate == "sle")
      bound.kind = Bound::Kind::UpperInclusive;
    else if (predicate == "sgt")
      bound.kind = Bound::Kind::LowerStrict;
    else if (predicate == "sge")
      bound.kind = Bound::Kind::LowerInclusive;
    else if (predicate == "eq")
      bound.kind = Bound::Kind::Equal;
    else if (predicate == "ne")
      bound.kind = Bound::Kind::NotEqual;
    else
      return std::nullopt;
    return bound;
  }
  if (leftIsConstant && !rightIsConstant) {
    bound.variable = cmp.getRhs();
    bound.constant = left;
    // `const < v` bounds `v` from below.
    if (predicate == "slt")
      bound.kind = Bound::Kind::LowerStrict;
    else if (predicate == "sle")
      bound.kind = Bound::Kind::LowerInclusive;
    else if (predicate == "sgt")
      bound.kind = Bound::Kind::UpperStrict;
    else if (predicate == "sge")
      bound.kind = Bound::Kind::UpperInclusive;
    else if (predicate == "eq")
      bound.kind = Bound::Kind::Equal;
    else if (predicate == "ne")
      bound.kind = Bound::Kind::NotEqual;
    else
      return std::nullopt;
    return bound;
  }
  return std::nullopt;
}

/// A clause for the report: the developer's words when available, otherwise the
/// comparison as written.
std::string describe(RequireOp clause) {
  if (auto reason = clause->getAttrOfType<StringAttr>("vv.reason"))
    return reason.getValue().str();
  auto cmp = clause.getCondition().getDefiningOp<CmpOp>();
  if (cmp && clause.getCondition().getDefiningOp())
    return "comparison at the clause";
  return "clause";
}

unsigned lineOf(Operation *operation) {
  if (auto file = dyn_cast<FileLineColLoc>(operation->getLoc()))
    return file.getLine();
  if (auto fused = dyn_cast<FusedLoc>(operation->getLoc()))
    for (Location nested : fused.getLocations())
      if (auto file = dyn_cast<FileLineColLoc>(nested))
        return file.getLine();
  return 0;
}

bool disjoint(const Bound &left, const Bound &right) {
  if (left.variable != right.variable)
    return false;

  // Equality against two different constants, or an equality outside the
  // other's range, cannot both hold.
  if (left.kind == Bound::Kind::Equal || right.kind == Bound::Kind::Equal) {
    const Bound &equality =
        left.kind == Bound::Kind::Equal ? left : right;
    const Bound &other = left.kind == Bound::Kind::Equal ? right : left;
    switch (other.kind) {
    case Bound::Kind::Equal:
      return equality.constant != other.constant;
    case Bound::Kind::NotEqual:
      return equality.constant == other.constant;
    case Bound::Kind::LowerInclusive:
      return equality.constant < other.constant;
    case Bound::Kind::LowerStrict:
      return equality.constant <= other.constant;
    case Bound::Kind::UpperInclusive:
      return equality.constant > other.constant;
    case Bound::Kind::UpperStrict:
      return equality.constant >= other.constant;
    }
    return false;
  }

  // Two bounds of the same direction never contradict each other; opposite
  // bounds do when the interval is empty.
  auto lower = [](Bound::Kind kind) {
    return kind == Bound::Kind::LowerInclusive || kind == Bound::Kind::LowerStrict;
  };
  auto strictLower = [](Bound::Kind kind) {
    return kind == Bound::Kind::LowerStrict;
  };
  auto strictUpper = [](Bound::Kind kind) {
    return kind == Bound::Kind::UpperStrict;
  };

  if (lower(left.kind) == lower(right.kind))
    return false; // both bound the same side; no contradiction
  const Bound *lowerBound = lower(left.kind) ? &left : &right;
  const Bound *upperBound = lower(left.kind) ? &right : &left;

  if (lowerBound->constant < upperBound->constant)
    return false;
  if (lowerBound->constant > upperBound->constant)
    return true;
  // Equal endpoints: the interval is a single point, which both bounds only
  // allow when neither side is strict.
  return strictLower(lowerBound->kind) || strictUpper(upperBound->kind);
}

} // namespace

PreconditionResult veryveri::analysis::analyzePreconditions(FuncOp function) {
  PreconditionResult result;

  SmallVector<RequireOp> clauses;
  function.walk([&](RequireOp require) {
    // Definedness conditions are not caller obligations, so they cannot
    // contradict a caller's contract.
    if (require->getAttrOfType<StringAttr>("vv.kind") ==
        StringAttr::get(function.getContext(), "domain"))
      return;
    clauses.push_back(require);
  });

  for (RequireOp clause : clauses) {
    Value condition = clause.getCondition();
    if (auto constant = condition.getDefiningOp<arith::ConstantOp>()) {
      if (auto value = dyn_cast<IntegerAttr>(constant.getValue());
          value && value.getInt() == 0) {
        result.unsatisfiable = true;
        result.contradictions.push_back(
            Contradiction{describe(clause), "the same clause",
                          "the clause is `require false`, so no input can "
                          "satisfy the entry contract",
                          lineOf(clause), lineOf(clause)});
      }
    }
  }

  if (result.unsatisfiable)
    return result;

  // Flatten conjunctions so `P && Q` contributes both bounds, keeping the
  // clause each bound came from so the report can name it in the developer's
  // words rather than as an anonymous comparison.
  SmallVector<Bound> bounds;
  for (RequireOp clause : clauses) {
    std::string text = describe(clause);
    SmallVector<Value> pending{clause.getCondition()};
    while (!pending.empty()) {
      Value atom = pending.pop_back_val();
      if (auto andOp = atom.getDefiningOp<arith::AndIOp>()) {
        pending.push_back(andOp.getLhs());
        pending.push_back(andOp.getRhs());
        continue;
      }
      if (auto bound = readBound(atom)) {
        if (bound->text.empty())
          bound->text = text;
        bound->line = lineOf(clause);
        bounds.push_back(*bound);
      }
    }
  }

  for (size_t i = 0; i < bounds.size(); ++i)
    for (size_t j = i + 1; j < bounds.size(); ++j)
      if (disjoint(bounds[i], bounds[j]))
        result.contradictions.push_back(
            Contradiction{bounds[i].text, bounds[j].text,
                          "the two clauses bound the same value in opposite "
                          "directions, so no input satisfies both",
                          bounds[i].line, bounds[j].line});

  return result;
}

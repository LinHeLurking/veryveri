//===- DomainBounds.h - the declared input range a conclusion covers -*- C++-*-===//
//
// A bounded result is only evidence for the inputs its exploration covered.
// "The amount proof covers 0..100" must not become "the amount proof covers
// everything", so the range a result states is compared with the range the
// caller declares before the caller inherits it.
//
// The parser is deliberately small: it reads the comparison shapes the
// frontends and the model checkers actually write (`a <= x <= b`, `x >= a`,
// `x < b`, `x == c`) and ignores everything else.  A shape it does not
// understand yields no bound, and an absent bound never widens a conclusion —
// it only means the caller and the dependency are compared on what both state.
//
//===----------------------------------------------------------------------===//

#ifndef VERYVERI_CORE_PROOFS_DOMAIN_BOUNDS_H
#define VERYVERI_CORE_PROOFS_DOMAIN_BOUNDS_H

#include "llvm/ADT/StringRef.h"

#include <cstdint>
#include <map>
#include <optional>
#include <string>

namespace veryveri::proofs {

/// One value's declared range.
struct Bounds {
  std::optional<int64_t> lower;
  std::optional<int64_t> upper;
  bool lowerStrict = false;
  bool upperStrict = false;

  /// True when this range is inside `other`.
  bool within(const Bounds &other) const;
  bool empty() const { return !lower && !upper; }
};

using BoundMap = std::map<std::string, Bounds>;

/// Reads every comparison of an identifier against integer literals.
///
/// Accepts `lo <= x <= hi`, `lo < x < hi`, `x >= lo`, `x <= hi`, `x > lo`,
/// `x < hi`, `x == c`, chained with `,`, `;`, `&&` or `and`, and tolerates the
/// descriptive text the frontends put next to a domain ("x: int (signed
/// 32-bit); 0 <= amount").
BoundMap parseBounds(llvm::StringRef text);

/// True when every bound stated in `covered` is met by `declared`.  A value
/// the caller says nothing about is not covered: silence is not a wider range.
bool covers(const BoundMap &covered, const BoundMap &declared);

/// A one-line rendering for reports.
std::string describeBounds(const BoundMap &bounds);

} // namespace veryveri::proofs

#endif // VERYVERI_CORE_PROOFS_DOMAIN_BOUNDS_H

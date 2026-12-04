//===- Tla.h - TLA+ module and TLC configuration emission -------*- C++-*-===//
//
// The generated module is the artifact the result is derived from, so it
// carries the modelling premises in its own text: the declared operation
// granularity with the atomicity premise, the fixed weak-fairness schedule, and
// the finite domain the search is restricted to.
//
//===----------------------------------------------------------------------===//

#ifndef VERYVERI_BACKENDS_TLC_TLA_H
#define VERYVERI_BACKENDS_TLC_TLA_H

#include "Model.h"

#include <cstdint>
#include <map>
#include <string>
#include <vector>

namespace veryveri::tlc {

/// The range the model is explored over for one state value.  `integer` is
/// false for values that carry no numeric range at all (booleans, strings);
/// those are finite by type and produce no bound in the result.
struct FieldRange {
  std::string variable;
  bool integer = true;
  int64_t lower = 0;
  int64_t upper = 0;
};

struct TlaOptions {
  /// One entry per state field, in declaration order.  The caller intersects
  /// every source that constrains the value (the model's declared domain and
  /// the task's iteration bounds) and hands the result here, so the module and
  /// the result state one and the same range.
  std::vector<FieldRange> ranges;
};

/// What the checker is asked to verify.
struct TlaGoal {
  /// Operator names for the `.cfg`, in declaration order.
  std::vector<std::string> invariants;
  std::vector<std::string> properties;
  /// Selected invariant/temporal names, empty when every declared goal is
  /// checked.
  std::string selected;
};

struct TlaModule {
  std::string moduleName;
  std::string text;
  std::string config;
  TlaGoal goal;
  /// Sanitised TLA+ action name -> declared operation name.
  std::map<std::string, std::string> actionNames;
  bool ok = true;
  std::string error;
};

/// The premise every model-derived result carries, naming the participating
/// operations exactly as declared.
std::string atomicityPremise(const std::vector<std::string> &operations);

/// The TLA+ identifier used for a declared source name (a state field, an
/// operation or a goal).  Counterexample rendering needs the same mapping the
/// module was emitted with.
std::string tlaIdentifier(llvm::StringRef name);

/// Renders the model as a TLA+ module and a TLC configuration.  `options`
/// carries the finite bounds from the task; `selectedProperty` is the task's
/// property name and restricts the check when it names a declared invariant or
/// temporal goal.
TlaModule emitTla(const ModelSpec &model, const TlaOptions &options,
                  const std::string &selectedProperty);

} // namespace veryveri::tlc

#endif // VERYVERI_BACKENDS_TLC_TLA_H

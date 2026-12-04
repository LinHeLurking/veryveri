//===- Translate.h - shared IR to Lean 4 definitions and theorems -*- C++ -*-===//
//
// The Lean backend translates the dependency slice of one observation point
// into Lean definitions and states one theorem:
//
//   for all formal parameters,
//     if the entry conditions and the definedness obligations hold,
//     then the predicate holds at the observation point.
//
// Everything that cannot be translated becomes an explicit `Gap` carrying the
// original operation's source location; nothing is approximated.  The model
// below is the single source of truth for the generated definitions, for the
// definedness obligations, and for the concrete counterexample search, so the
// three cannot disagree about the semantics.  The kernel still checks every
// claim: a counterexample is only reported after Lean accepts the concrete
// negated instance.
//
//===----------------------------------------------------------------------===//

#ifndef VERYVERI_BACKENDS_LEAN_TRANSLATE_H
#define VERYVERI_BACKENDS_LEAN_TRANSLATE_H

#include "core/verification/Result.h"
#include "core/verification/Task.h"

#include "mlir/IR/BuiltinOps.h"
#include "llvm/ADT/StringRef.h"
#include "llvm/Support/Error.h"

#include <memory>
#include <string>
#include <vector>

namespace veryveri::lean {

struct SourceLoc {
  std::string file;
  uint32_t line = 0;
  uint32_t column = 0;

  std::string str() const;
  bool likelySame(const SourceLoc &other) const;
};

struct Gap {
  SourceLoc loc;
  std::string what;
  std::string describe() const;
};

struct Obligation {
  std::string name;        // Lean definition name of the obligation
  std::string def;         // `def <name> (params) : Prop := <prop>`
  std::string description; // human readable
  SourceLoc loc;
  /// The clause is the `on_reject` require of the analysed function: normal
  /// return is forbidden where it is false.
  bool onReject = false;
};

enum class TypeKind { Int, Bool, String, Record, MachineInt, Seq };

struct LeanType;
using LeanTypePtr = std::shared_ptr<const LeanType>;

struct LeanType {
  TypeKind kind = TypeKind::Int;
  std::string lean;   // Lean type expression
  unsigned width = 0; // machine integer width
  std::vector<std::string> fieldLean;
  std::vector<std::string> fieldSource;
  std::vector<LeanTypePtr> fieldTypes;
};

struct Param {
  std::string name;                // Lean binder name
  LeanTypePtr type;
  std::vector<std::string> bounds; // Prop expressions for machine integers
};

/// A concrete value for the counterexample search.  Integers are exact in
/// `__int128`; `defined == false` means the execution reached an operation
/// whose source semantics has a domain obligation (divide by zero, signed
/// overflow) and therefore is not a program behaviour to compare against.
struct ConcreteValue {
  enum class Kind { Int, Bool, String, Record, Seq } kind = Kind::Int;
  __int128 i = 0;
  bool b = false;
  std::string s;
  std::vector<std::pair<std::string, ConcreteValue>> fields;
  /// Elements of a sequence value, in order.
  std::vector<ConcreteValue> elements;
  bool defined = true;
  std::string undefReason;
  SourceLoc undefLoc;
};

struct Counterexample {
  bool found = false;
  std::vector<ConcreteValue> args;
  std::string reason;
  /// A concrete input that makes a definedness obligation fail inside the
  /// declared input domain.  This is a coverage gap, never a violation.
  bool hasDomainWitness = false;
  std::vector<ConcreteValue> domainWitnessArgs;
  std::string domainWitnessReason;
  SourceLoc domainWitnessLoc;
  /// The search stopped because the enumeration budget was exhausted.
  bool budgetExhausted = false;
  /// Number of concrete inputs evaluated.
  unsigned exploredStates = 0;
  /// Some concrete input satisfied every path hypothesis and obligation.  A
  /// rejection clause is only credited when its path is shown reachable.
  bool pathReachable = false;
  std::vector<ConcreteValue> reachableArgs;
};

namespace detail {
struct ModelState;
} // namespace detail

/// A `vv.fold` met while translating the claim: the text of the whole
/// `List.foldl` expression (so the claim can be abstracted over its result) and
/// the pieces the inductive route needs.
struct FoldSite {
  std::string binder;
  std::string accName, elementName;
  std::string accType, elementType;
  std::string expr;      // the full `(List.foldl ...)` text as it occurs in claims
  std::string initExpr, seqExpr, bodyExpr;
  SourceLoc loc;
};

struct ClaimModel {
  bool ok = false;
  /// The observation is on a rejection exit (`vv.ensure {on = "reject"}`).
  bool rejection = false;
  std::string error;          // tool-level failure when !ok

  std::string claimId;
  std::string function;       // MLIR symbol actually analysed
  SourceLoc observation;
  std::string observationNote;

  std::vector<std::string> recordDecls;
  std::vector<std::string> functionDefs;
  std::vector<std::string> condDefs;   // `def ... : Prop := ...`
  std::vector<std::string> condNames;
  std::vector<std::string> condTexts;
  std::string claimDef;                // `def ... : Prop := ...`
  std::string claimName;               // the def name
  std::vector<std::string> functionDefNames;
  std::vector<Obligation> obligations;
  std::vector<Gap> gaps;
  std::vector<::veryveri::verification::TrustedScope> trustedScopes;
  std::vector<std::string> assumptions;
  /// `on_reject` conditions the claim was checked against, for the report.
  std::vector<std::string> onRejectTexts;
  /// The clause is about a normal return that cannot happen: a rejecting guard
  /// refuses on every input (its condition is closed and false) or the source
  /// marks the path unreachable.  `noExitCondition` is that false condition.
  bool noNormalExit = false;
  SourceLoc noNormalExitLoc;
  std::string noNormalExitReason;
  /// The Prop of the false guard condition, for the no-exit theorem.
  std::string noExitProp;
  /// A symbolic guard condition was taken as a hypothesis of a normal-return
  /// claim, so the claim is only meaningful if some input satisfies it.
  bool guardConditions = false;
  /// Call sites decided from a published summary, and call sites inlined.
  std::vector<std::string> usedTheorems;
  std::vector<std::string> inlinedFunctions;
  /// Theorem hints that were not used, with the reason.
  std::vector<std::string> hintNotes;
  /// The claim proposition (without the `def` header), the folds it passed
  /// through, and the inductive route over one of them.  The route is only a
  /// way of proving the claim theorem: the verdict still comes from the
  /// composed theorem the kernel accepts.
  std::string claimProp;
  std::vector<FoldSite> foldSites;
  bool useInduction = false;
  int inductionSite = -1;
  /// Index of the first fold whose result the claim mentions, or -1.
  int inductionCandidate() const;
  /// `inv` over the fold result, plus the `h0` and `hstep` theorems.
  std::string inductionTheoremsText() const;
  std::string scope;
  std::vector<Param> params;

  std::shared_ptr<detail::ModelState> state;

  bool hasGaps() const { return !gaps.empty(); }
  std::string paramBinders() const;
  std::string argumentList() const;

  /// `∀ params, bounds → conditions → obligations → claim`
  std::string theoremStatement(bool includeObligationHyps) const;
  std::string definitionsText() const;
  std::vector<std::string> simpLemmas() const;
  std::string claimTheoremName() const { return claimName + "_holds"; }
  /// The unconditional statement: the claim theorem with every definedness
  /// obligation discharged by its own checked theorem.
  std::string provedTheoremName() const { return claimName + "_proved"; }
  /// Lean source with the claim theorem.  With `withObligationTheorems` each
  /// definedness obligation is also proved; without it the claim is checked
  /// conditionally on them.
  std::string renderProofFile(bool withObligationTheorems) const;
  /// `∀ params, ¬ noExitCondition`: the kernel-checked statement that no
  /// normal exit exists.
  std::string renderNoExitFile() const;
  /// Concrete negated instance: bounds ∧ conditions ∧ obligations ∧ ¬claim.
  std::string renderCounterexampleFile(const std::vector<ConcreteValue> &args,
                                       const std::string &theoremName,
                                       int violatedObligation = -1) const;
};

/// One execution path through the inlined multi-return callees.  Filled while
/// the model is built along a path script; the driver enumerates scripts
/// depth first, so `arity` tells it which alternatives remain.
struct PathTrace {
  /// Alternative taken at each multi-path callee call, in the order met.
  std::vector<unsigned> choices;
  /// Number of alternatives at each of those choice points.
  std::vector<unsigned> arity;
  /// The path in source terms, e.g. the branch edges and callee returns taken.
  std::string description;
  /// Path hypotheses in the order they were met.
  std::vector<std::string> conditions;
  /// Callee symbols whose bodies the path went through, outermost first.
  std::vector<std::string> callees;
  /// The scripted path ends at a path the source marks unreachable
  /// (`vv.assume %false`): it is excluded, not an execution path to report.
  bool excluded = false;
};

/// Builds the model for the task's observation point.  With `script`, the i-th
/// multi-path callee call follows alternative script[i] (0 once the script is
/// exhausted) and that path's condition becomes a hypothesis of the claim;
/// without it every path of such a callee is merged into one value.
llvm::Expected<ClaimModel> buildClaimModel(mlir::ModuleOp module,
                                           const verification::Task &task,
                                           llvm::StringRef modulePath,
                                           llvm::StringRef moduleText,
                                           const std::vector<unsigned> *script = nullptr,
                                           PathTrace *trace = nullptr);

/// Enumerates concrete inputs inside the declared domain and returns the first
/// one that falsifies the predicate while satisfying the entry conditions and
/// every definedness obligation.  The caller must still have Lean accept the
/// concrete negated instance before reporting `violated`.
Counterexample searchCounterexample(const ClaimModel &model,
                                    unsigned budget = 4096,
                                    int targetObligation = -1);

} // namespace veryveri::lean

#endif // VERYVERI_BACKENDS_LEAN_TRANSLATE_H

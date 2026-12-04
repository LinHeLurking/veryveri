//===- Tla.cpp - TLA+ module and TLC configuration emission ---------------===//

#include "Tla.h"

#include "core/ir/VeryVeriTypes.h"

#include "llvm/ADT/StringSet.h"
#include "llvm/Support/raw_ostream.h"

#include <algorithm>

namespace veryveri::tlc {
namespace {

bool isIdentifierChar(char character) {
  return (character >= 'a' && character <= 'z') ||
         (character >= 'A' && character <= 'Z') ||
         (character >= '0' && character <= '9') || character == '_';
}

/// TLA+ identifiers are letter/underscore followed by letters, digits and
/// underscores.  A declared source symbol may contain anything, so the mapping
/// is recorded instead of being assumed.
std::string sanitize(llvm::StringRef name) {
  std::string text;
  for (char character : name)
    text.push_back(isIdentifierChar(character) ? character : '_');
  if (text.empty())
    text = "unnamed";
  if (text.front() >= '0' && text.front() <= '9')
    text.insert(text.begin(), 'x');
  return text;
}

/// Projects one field out of a successor-state expression, pushing a
/// conditional record down to its fields.
ExprPtr projectStateField(const ExprPtr &expr, llvm::StringRef field) {
  if (!expr)
    return nullptr;
  switch (expr->kind) {
  case Expr::Kind::Record:
    for (const auto &entry : expr->fields)
      if (entry.first == field)
        return entry.second;
    return nullptr;
  case Expr::Kind::RecordVar:
    return Expr::field(field.str());
  case Expr::Kind::Ite: {
    ExprPtr thenValue = projectStateField(expr->b, field);
    ExprPtr elseValue = projectStateField(expr->c, field);
    if (!thenValue || !elseValue)
      return nullptr;
    return Expr::ite(expr->a, thenValue, elseValue);
  }
  default:
    return nullptr;
  }
}

class Emitter {
public:
  Emitter(const ModelSpec &model, const TlaOptions &options)
      : model(model), options(options) {}

  TlaModule run(const std::string &selectedProperty);

private:
  std::string reserve(std::string name);
  void collectNames();
  void header(std::string &out);
  void stateVariables(std::string &out);
  void bounds(std::string &out);
  void initial(std::string &out);
  void actions(std::string &out);
  void next(std::string &out);
  void specification(std::string &out);
  const TemporalDecl *selectedTemporalName(const std::string &name) const;
  bool isGoalName(const std::string &name) const;
  void goals(std::string &out, TlaGoal &goal,
             const std::string &selectedProperty);
  void config(TlaModule &module);
  std::optional<std::string> fieldValue(const Transition &transition,
                                        const StateField &field);

  const ModelSpec &model;
  TlaOptions options;
  llvm::StringSet<> reserved;
  /// TLA+ name of every declared step, aligned with model.transitions.
  std::vector<std::string> stepNames;
  /// TLA+ names of the steps the runtime schedules and therefore has to be
  /// weakly fair to: the declared operations, not the environment steps.
  std::vector<std::string> fairNames;
  /// TLA+ names of the description-only `vv.env_action` stubs.
  std::vector<std::string> envNames;
};

/// Reserves an operator name.  A declared operation may be named like a state
/// field (the split ledger declares `debit` and `credit` operations over
/// `debit` and `credit` fields), which TLA+ does not allow for one symbol, so the
/// operator is suffixed rather than the variable renamed: the state keeps the
/// names the source uses and the header records the mapping.
std::string Emitter::reserve(std::string name) {
  if (!reserved.contains(name)) {
    reserved.insert(name);
    return name;
  }
  std::string candidate = name + "_step";
  unsigned suffix = 1;
  while (reserved.contains(candidate))
    candidate = name + "_step" + std::to_string(++suffix);
  reserved.insert(candidate);
  return candidate;
}

void Emitter::collectNames() {
  for (const char *builtin : {"vars", "Init", "Next", "Spec", "Bounds", "Min",
                              "Max", "TRUE", "FALSE"})
    reserved.insert(builtin);
  for (const StateField &field : model.state)
    reserved.insert(sanitize(field.name));
  stepNames.clear();
  fairNames.clear();
  for (const OperationDecl &decl : model.operations) {
    std::string name = reserve(sanitize(decl.name));
    stepNames.push_back(name);
    if (decl.kind != "environment")
      fairNames.push_back(name);
  }
  envNames.clear();
  for (const EnvActionDecl &decl : model.envActions)
    envNames.push_back(reserve("env_" + sanitize(decl.name)));
  // Invariant and temporal operators are emitted after the steps; reserve their
  // names now so a declared operation cannot take them.
  for (const InvariantDecl &invariant : model.invariants)
    reserve("Inv_" + sanitize(invariant.name));
  for (const TemporalDecl &temporal : model.temporal)
    reserve("Prop_" + sanitize(temporal.name));
}

void Emitter::header(std::string &out) {
  llvm::raw_string_ostream stream(out);
  stream << "---- MODULE " << sanitize(model.symbol) << " ----\n";
  stream << "\\* Generated by the VeryVeri TLC backend (veryveri-tlc).\n";
  stream << "\\* Model @" << model.symbol
         << " from the shared IR; one atomic step per declared operation.\n";
  stream << "\\*\n";
  stream << "\\* Declared operations (one atomic step each):\n";
  for (auto [index, decl] : llvm::enumerate(model.operations)) {
    if (decl.kind == "environment")
      continue;
    stream << "\\*   " << decl.name << "  <-  " << decl.callee
           << "  as " << stepNames[index];
    if (!decl.file.empty())
      stream << "  (" << decl.file << ":" << decl.line << ")";
    stream << "\n";
  }
  bool environmentHeader = false;
  for (auto [index, decl] : llvm::enumerate(model.operations)) {
    if (decl.kind != "environment")
      continue;
    if (!environmentHeader) {
      stream << "\\* Environment steps (one step each, not weakly fair):\n";
      environmentHeader = true;
    }
    stream << "\\*   " << decl.name << "  <-  " << decl.callee
           << "  as " << stepNames[index] << "  (kind = \"environment\")";
    if (!decl.file.empty())
      stream << "  (" << decl.file << ":" << decl.line << ")";
    stream << "\n";
  }
  for (auto [index, decl] : llvm::enumerate(model.envActions))
    stream << "\\*   environment action " << decl.name << " (\"" << decl.effect
           << "\") as " << envNames[index] << "\n";
  stream << "\\*\n";
  stream << "\\* ATOMICITY PREMISE.  The declared operations (kind = \"operation\") are\n";
  stream << "\\* atomic relative to each other in production.  The developer\n";
  stream << "\\* guarantees this premise; this module does not model or check the\n";
  stream << "\\* implementation's synchronisation.  Environment steps are not part of\n";
  stream << "\\* that premise.\n";
  stream << "\\*\n";
  stream << "\\* FAIRNESS.  The runtime's weak fairness is fixed and identical for\n";
  stream << "\\* every project and model, so it is not a parameter here: every\n";
  stream << "\\* declared operation step (kind = \"operation\") is weakly fair.  A step\n";
  stream << "\\* the implementation does not perform (kind = \"environment\", or a\n";
  stream << "\\* description-only vv.env_action) takes part in Next but is not fair.\n";
  stream << "\\*\n";
  bool anyInteger = false;
  for (const FieldRange &range : options.ranges)
    anyInteger = anyInteger || range.integer;
  if (anyInteger) {
    stream << "\\* FINITE DOMAIN.  Every integer state value is restricted to the\n";
    stream << "\\* range stated per value below; a step whose result leaves its\n";
    stream << "\\* value's range is not taken.\n";
    for (const FieldRange &range : options.ranges) {
      if (!range.integer)
        continue;
      stream << "\\*   " << range.variable << " \\in " << range.lower << ".."
             << range.upper << "\n";
    }
  } else {
    stream << "\\* FINITE DOMAIN.  The model has no integer state value, so no\n";
    stream << "\\* numeric range is imposed; its values are finite by type.\n";
  }
  stream << "EXTENDS Naturals, Integers\n\n";
}

void Emitter::stateVariables(std::string &out) {
  llvm::raw_string_ostream stream(out);
  stream << "VARIABLES ";
  for (auto [index, field] : llvm::enumerate(model.state)) {
    if (index)
      stream << ", ";
    stream << sanitize(field.name);
  }
  stream << "\nvars == <<";
  for (auto [index, field] : llvm::enumerate(model.state)) {
    if (index)
      stream << ", ";
    stream << sanitize(field.name);
  }
  stream << ">>\n\n";
}

void Emitter::bounds(std::string &out) {
  llvm::raw_string_ostream stream(out);
  // Per-value ranges: two values may have unrelated domains once the model
  // declares one, so a single Min..Max pair would be a lie about one of them.
  std::map<std::string, std::pair<int64_t, int64_t>> ranges;
  for (const FieldRange &range : options.ranges)
    if (range.integer)
      ranges[range.variable] = {range.lower, range.upper};
  bool first = true;
  stream << "Bounds == ";
  for (const StateField &field : model.state) {
    auto it = ranges.find(field.name);
    if (it == ranges.end())
      continue;
    stream << (first ? "" : "          /\\ ");
    first = false;
    stream << sanitize(field.name) << " \\in " << it->second.first << ".."
           << it->second.second << "\n";
  }
  if (first)
    stream << "TRUE\n";
  stream << "\n";
}

void Emitter::initial(std::string &out) {
  llvm::raw_string_ostream stream(out);
  stream << "Init ==\n";
  for (const StateField &field : model.state) {
    const ExprPtr *value = nullptr;
    for (const auto &entry : model.initial)
      if (field.name == entry.first)
        value = &entry.second;
    std::optional<std::string> text;
    if (value)
      text = emitScalar(*value);
    stream << "  /\\ " << sanitize(field.name) << " = "
           << (text ? *text : "0") << "\n";
  }
  stream << "  /\\ Bounds\n\n";
}

std::optional<std::string> Emitter::fieldValue(const Transition &transition,
                                               const StateField &field) {
  if (!transition.successor || transition.stuttering)
    return std::nullopt;
  ExprPtr value = projectStateField(transition.successor, field.name);
  if (!value)
    return std::nullopt;
  // A conditional that selects the same value on both sides does not depend on
  // the condition; keep the emitted action readable.
  if (value->kind == Expr::Kind::Ite) {
    std::optional<std::string> thenText = emitScalar(value->b);
    std::optional<std::string> elseText = emitScalar(value->c);
    if (thenText && elseText && *thenText == *elseText)
      return thenText;
  }
  return emitScalar(value);
}

void Emitter::actions(std::string &out) {
  llvm::raw_string_ostream stream(out);
  for (auto [index, transition] : llvm::enumerate(model.transitions)) {
    stream << (transition.environment ? "\\* environment step "
                                      : "\\* declared operation ")
           << transition.operation
           << (transition.stuttering ? " (observes the state: no state change)"
                                     : "")
           << "\n";
    stream << stepNames[index] << " ==\n";
    stream << "  /\\ Bounds\n";
    if (transition.guard) {
      std::optional<std::string> guard = emitScalar(transition.guard);
      stream << "  /\\ " << (guard ? *guard : "TRUE")
             << "  \\* declared enabled condition\n";
    }
    if (!transition.successor || transition.stuttering) {
      stream << "  /\\ UNCHANGED vars\n";
    } else {
      for (const StateField &field : model.state) {
        std::optional<std::string> text = fieldValue(transition, field);
        stream << "  /\\ " << sanitize(field.name) << "' = "
               << (text ? *text : sanitize(field.name)) << "\n";
      }
    }
    stream << "  /\\ Bounds'  \\* successor stays inside the finite domain\n\n";
  }

  for (auto [index, action] : llvm::enumerate(model.envActions)) {
    stream << "\\* environment action " << action.name << ": \"" << action.effect
           << "\"\n";
    stream << "\\* The declaration carries no transition body, so its effect on\n";
    stream << "\\* the model state cannot be derived from the IR.  It is modelled\n";
    stream << "\\* as a stuttering environment step and recorded as an assumption\n";
    stream << "\\* of every result derived from this module.\n";
    stream << envNames[index] << " ==\n";
    stream << "  /\\ Bounds\n";
    stream << "  /\\ UNCHANGED vars\n\n";
  }
}

void Emitter::next(std::string &out) {
  llvm::raw_string_ostream stream(out);
  stream << "Next ==\n";
  bool first = true;
  for (const std::string &name : stepNames) {
    stream << (first ? "  \\/ " : "     \\/ ") << name << "\n";
    first = false;
  }
  for (const std::string &name : envNames) {
    stream << (first ? "  \\/ " : "     \\/ ") << name << "\n";
    first = false;
  }
  if (first)
    stream << "  \\/ UNCHANGED vars\n";
  stream << "\n";
}

void Emitter::specification(std::string &out) {
  llvm::raw_string_ostream stream(out);
  stream << "Spec == Init /\\ [][Next]_vars\n";
  for (const std::string &name : fairNames)
    stream << "             /\\ WF_vars(" << name << ")\n";
  stream << "\n";
}

const TemporalDecl *
Emitter::selectedTemporalName(const std::string &name) const {
  for (const TemporalDecl &temporal : model.temporal)
    if (temporal.name == name)
      return &temporal;
  return nullptr;
}

bool Emitter::isGoalName(const std::string &name) const {
  for (const InvariantDecl &invariant : model.invariants)
    if (invariant.name == name)
      return true;
  for (const TemporalDecl &temporal : model.temporal)
    if (temporal.name == name)
      return true;
  return false;
}

void Emitter::goals(std::string &out, TlaGoal &goal,
                    const std::string &selectedProperty) {
  llvm::raw_string_ostream stream(out);
  bool matched = selectedProperty.empty();

  for (const InvariantDecl &invariant : model.invariants) {
    if (!selectedProperty.empty() && selectedProperty == invariant.name)
      matched = true;
    std::string text;
    std::optional<std::string> predicate = emitScalar(invariant.predicate);
    if (!invariant.on.empty()) {
      stream << "\\* state invariant " << invariant.name
             << " is limited to operation boundaries (" << invariant.on
             << ") and is not modelled\n";
      continue;
    }
    if (!predicate) {
      stream << "\\* state invariant " << invariant.name
             << " is not modelled\n";
      continue;
    }
    std::string name = "Inv_" + sanitize(invariant.name);
    stream << "\\* state invariant " << invariant.name << "\n";
    stream << name << " == " << *predicate << "\n\n";
    goal.invariants.push_back(name);
  }

  // A property name selects the temporal goal it names; a name that belongs to
  // an invariant leaves the temporal goals out of this claim; no name means the
  // whole model is checked.
  const bool selectTemporal = selectedTemporalName(selectedProperty) != nullptr;
  for (const TemporalDecl &temporal : model.temporal) {
    if (!selectedProperty.empty() &&
        (selectTemporal ? selectedProperty != temporal.name : true))
      continue;
    if (!selectedProperty.empty() && selectedProperty == temporal.name)
      matched = true;
    std::optional<std::string> from = emitScalar(temporal.from);
    std::string name = "Prop_" + sanitize(temporal.name);
    if (!from) {
      stream << "\\* temporal goal " << temporal.name << " is not modelled\n";
      continue;
    }
    stream << "\\* temporal goal " << temporal.name << " (" << temporal.kind
           << ")\n";
    if (temporal.kind == "leads_to") {
      std::optional<std::string> to = emitScalar(temporal.to);
      if (!to) {
        stream << "\\* temporal goal " << temporal.name
               << " is not modelled\n";
        continue;
      }
      stream << name << " == (" << *from << ") ~> (" << *to << ")\n\n";
    } else if (temporal.kind == "always") {
      stream << name << " == [](" << *from << ")\n\n";
    } else if (temporal.kind == "eventually") {
      stream << name << " == <>(" << *from << ")\n\n";
    } else {
      stream << "\\* temporal goal " << temporal.name
             << " has an unknown kind \"" << temporal.kind << "\"\n";
      continue;
    }
    goal.properties.push_back(name);
  }

  if (!selectedProperty.empty() && !matched)
    stream << "\\* requested property \"" << selectedProperty
           << "\" is not declared by the model\n";
}

void Emitter::config(TlaModule &module) {
  llvm::raw_string_ostream stream(module.config);
  stream << "\\* Generated by the VeryVeri TLC backend (veryveri-tlc).\n";
  stream << "\\* Fairness is fixed weak fairness over every declared operation\n";
  stream << "\\* step and is written in the module, not configured here.\n";
  stream << "SPECIFICATION Spec\n";
  for (const std::string &invariant : module.goal.invariants)
    stream << "INVARIANT " << invariant << "\n";
  for (const std::string &property : module.goal.properties)
    stream << "PROPERTY " << property << "\n";
  // A state in which no declared operation is enabled is quiescence in this
  // model, not an error: liveness is judged by the temporal goals.
  stream << "CHECK_DEADLOCK FALSE\n";
}

TlaModule Emitter::run(const std::string &selectedProperty) {
  TlaModule result;
  result.moduleName = sanitize(model.symbol);

  for (const FieldRange &range : options.ranges)
    if (range.integer && range.lower > range.upper) {
      result.ok = false;
      result.error = "the finite range of \"" + range.variable +
                     "\" is empty: lower " + std::to_string(range.lower) +
                     " is above upper " + std::to_string(range.upper);
      return result;
    }
  if (options.ranges.size() != model.state.size()) {
    result.ok = false;
    result.error = "the exploration ranges do not match the model's state";
    return result;
  }

  // A field the successor expression does not determine would otherwise be
  // emitted as unchanged, which is an approximation; refuse instead.
  for (const Transition &transition : model.transitions) {
    if (!transition.successor || transition.stuttering)
      continue;
    for (const StateField &field : model.state) {
      if (fieldValue(transition, field))
        continue;
      result.ok = false;
      result.error =
          "the successor state of operation \"" + transition.operation +
          "\" does not determine field \"" + field.name +
          "\"; the transition is not modelled";
      return result;
    }
  }

  collectNames();
  header(result.text);
  stateVariables(result.text);
  bounds(result.text);
  initial(result.text);
  actions(result.text);
  next(result.text);
  specification(result.text);
  goals(result.text, result.goal, selectedProperty);
  result.text += "====\n";

  if (!selectedProperty.empty() && !isGoalName(selectedProperty)) {
    result.ok = false;
    result.error = "the model does not declare the requested property \"" +
                   selectedProperty + "\"";
    return result;
  }
  if (result.goal.invariants.empty() && result.goal.properties.empty()) {
    result.ok = false;
    result.error =
        selectedProperty.empty()
            ? "the model declares no invariant and no temporal goal that this "
              "backend can model, so there is nothing to check"
            : "the model does not declare the requested property \"" +
                  selectedProperty + "\"";
    return result;
  }

  config(result);
  for (auto [index, decl] : llvm::enumerate(model.operations))
    result.actionNames[stepNames[index]] = decl.name;
  for (auto [index, decl] : llvm::enumerate(model.envActions))
    result.actionNames[envNames[index]] = decl.name;
  return result;
}

} // namespace

std::string tlaIdentifier(llvm::StringRef name) { return sanitize(name); }

std::string atomicityPremise(const std::vector<std::string> &operations) {
  std::string names;
  for (auto [index, operation] : llvm::enumerate(operations)) {
    if (index)
      names += index + 1 == operations.size() ? " and " : ", ";
    names += operation;
  }
  const std::string guarantee =
      " the developer guarantees this premise (transactions, synchronisation "
      "or the execution environment) and VeryVeri does not check the "
      "implementation's synchronisation";
  if (operations.size() == 1)
    return "the declared operation (" + names +
           ") is the only modelled step, so it is atomic with respect to the "
           "model; executing it while another writer changes the same state is "
           "outside the model," +
           guarantee;
  return "the declared operations (" + names +
         ") are atomic relative to each other in production;" + guarantee;
}

TlaModule emitTla(const ModelSpec &model, const TlaOptions &options,
                  const std::string &selectedProperty) {
  Emitter emitter(model, options);
  return emitter.run(selectedProperty);
}

} // namespace veryveri::tlc

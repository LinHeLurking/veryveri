// Bootstrap: the native core checked with the same frontend, library and
// backend a project uses.
//
// The functions under test are the real ones: `gate` decides a claim's verdict
// and `strengthRank` orders levels.  Only headers are included — the frontend
// follows the calls into core/evidence/Evidence.cpp and
// core/verification/Task.cpp through the project's compilation database, so
// nothing here duplicates or re-includes production code.
//
// Contracts are written here, in the verification file, exactly as a project
// writes them: a `require` names the situation the clause is about, and the
// `ensure` states what must hold in it.

#include "core/evidence/Evidence.h"
#include "core/verification/Task.h"

#include <veryveri/verification.h>

using veryveri::evidence::GateInput;
using veryveri::evidence::GateOutcome;
using veryveri::evidence::PolicyResult;
using veryveri::evidence::gate;
using veryveri::verification::Level;
using veryveri::verification::strengthRank;

// The ordering the gate relies on: a proof outranks a bounded check, which
// outranks a source guard.  Cross-function: each helper calls strengthRank,
// whose body is a switch over the level.
int provedRank() { return static_cast<int>(strengthRank(Level::Proved)); }
int boundedRank() { return static_cast<int>(strengthRank(Level::BoundedProved)); }
int runtimeRank() { return static_cast<int>(strengthRank(Level::RuntimeChecked)); }
int provedAboveBounded() { return provedRank() - boundedRank(); }
int boundedAboveRuntime() { return boundedRank() - runtimeRank(); }

V_VERIFY_PROPERTY("proved outranks bounded and bounded outranks runtime", ()) {
  V_ENSURE(provedAboveBounded() > 0);
  V_ENSURE(boundedAboveRuntime() > 0);
}

// A concrete counterexample settles the claim whatever else the analysis says:
// the first branch of `gate` must be the one that fires, for every input.
V_VERIFY_PROPERTY("a counterexample is always a violation", (GateInput input)) {
  V_REQUIRE(input.counterexample);
  GateOutcome outcome = gate(input);
  V_ENSURE(outcome.result == PolicyResult::Violated);
}

// A checker that could not run says nothing about the program: an input that
// is not refuted but not checked must not be reported as a verdict.
V_VERIFY_PROPERTY("a checker failure is never a verdict", (GateInput input)) {
  V_REQUIRE(input.toolError);
  V_REQUIRE(!input.counterexample);
  GateOutcome outcome = gate(input);
  V_ENSURE(outcome.result == PolicyResult::ToolError);
}

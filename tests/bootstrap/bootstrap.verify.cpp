// Bootstrap: the native core verifies its own C++ with the same frontend and
// backend a project uses.  The functions under test are the real ones from
// core/evidence: `gate` decides a claim's verdict, and it calls `strengthRank`
// to compare levels.
//
// The property is cross-function on purpose: a proof for `gate` is only
// meaningful because the ordering `strengthRank` returns is itself justified.

#include "core/evidence/Evidence.cpp"
#include "core/verification/Task.cpp"

#include <veryveri/verification.h>

using veryveri::evidence::gate;
using veryveri::evidence::GateInput;
using veryveri::evidence::GateOutcome;
using veryveri::evidence::PolicyResult;
using veryveri::evidence::TrustPolicy;
using veryveri::verification::Level;
using veryveri::verification::strengthRank;

// The ordering the gate relies on: a proof outranks a bounded check, which
// outranks a source guard.
int provedRank() { return static_cast<int>(strengthRank(Level::Proved)); }
int boundedRank() { return static_cast<int>(strengthRank(Level::BoundedProved)); }
int runtimeRank() { return static_cast<int>(strengthRank(Level::RuntimeChecked)); }

int provedAboveBounded() { return provedRank() - boundedRank(); }
int boundedAboveRuntime() { return boundedRank() - runtimeRank(); }

V_VERIFY_PROPERTY("proved outranks bounded and bounded outranks runtime", ()) {
  V_ENSURE(provedAboveBounded() > 0);
  V_ENSURE(boundedAboveRuntime() > 0);
}

// A claim whose evidence is exactly the target is satisfied: the gate must not
// demand more than the design asks for.
V_VERIFY_PROPERTY("evidence at the target level is satisfied", ()) {
  GateInput input;
  input.target = Level::BoundedProved;
  input.own = Level::BoundedProved;
  input.maxDowngrade = 0;
  GateOutcome outcome = gate(input);
  V_ENSURE(outcome.result == PolicyResult::Satisfied);
}

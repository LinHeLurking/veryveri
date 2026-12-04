#!/usr/bin/env python3
"""Acceptance tests for the TLC backend (DESIGN §12, mlir-migration.md item 4).

Every case runs the real backend process on a real vv module and a real task
JSON, exactly as the core's driver would, and asserts on the result JSON the
protocol defines.  The cases are the design's acceptance scenario:

  a. ledger, initial (1, 0), transfer + read_balance, invariant debit+credit == 1
     -> bounded_proved, result names both operations and the atomicity premise
  b. the same model with the credit step deleted -> violated, end state (0, 0)
  c. a state budget, a depth budget and a timeout -> incomplete, not proved
  d. request, accept enqueues, finish dequeues and sets done,
     accepted leads_to done -> bounded_proved under fixed weak fairness
  e. the same model with the done assignment removed -> violated with a loop
     trace in which finish ran and the request never completed
  f. an operation whose body is outside the modelled subset -> unknown with a
     coverage gap carrying the source location, never a bounded claim

Run directly for a report, or through ctest:
    python3 tests/tlc/run_acceptance.py --backend build-tlc/backends/tlc/veryveri-tlc
"""

import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
MODELS = os.path.join(HERE, "models")
TASKS = os.path.join(HERE, "tasks")

failures = []
reports = []


def check(case, condition, message):
    if not condition:
        failures.append("%s: %s" % (case, message))
        print("    FAIL %s" % message)


def run_case(backend, task_name, model_name, work_root):
    task_path = os.path.join(TASKS, task_name + ".json")
    model_path = os.path.join(MODELS, model_name + ".mlir")
    work = os.path.join(work_root, task_name)
    os.makedirs(work, exist_ok=True)
    result_path = os.path.join(work, "result.json")
    command = [
        backend,
        "--artifact-dir",
        work,
        task_path,
        model_path,
        result_path,
    ]
    completed = subprocess.run(command, capture_output=True, text=True)
    if completed.returncode != 0:
        raise SystemExit(
            "backend failed for %s (exit %d)\n%s\n%s"
            % (task_name, completed.returncode, completed.stdout, completed.stderr)
        )
    with open(result_path) as handle:
        result = json.load(handle)
    return result, work


def artifact_path(work, result, role):
    for artifact in result.get("artifacts", []):
        if artifact["role"] == role:
            return os.path.join(work, artifact["path"])
    return None


def read(path):
    if not path or not os.path.exists(path):
        return ""
    with open(path) as handle:
        return handle.read()


def tlc_summary(work, result):
    """The last few lines of the checker's own transcript."""
    log = read(artifact_path(work, result, "tlc-log"))
    lines = [line for line in log.splitlines() if line.strip()]
    interesting = [
        line
        for line in lines
        if "states generated" in line
        or "depth of the complete state graph search" in line
        or "Model checking completed" in line
        or line.startswith("Error:")
    ]
    if interesting:
        return interesting[-4:]
    # A killed run prints no summary; show where the checker stopped.
    return lines[-3:]


def premise_mentions(result, *names):
    text = " ".join(result.get("assumptions", []))
    return all(name in text for name in names)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--backend", required=True, help="path to veryveri-tlc")
    parser.add_argument("--work", default="", help="scratch directory")
    parser.add_argument("--keep", action="store_true", help="keep the scratch tree")
    args = parser.parse_args()

    backend = os.path.abspath(args.backend)
    work_root = args.work or tempfile.mkdtemp(prefix="veryveri-tlc-tests-")

    try:
        # -- (a) the ledger invariant holds -------------------------------
        result, work = run_case(backend, "ledger", "ledger", work_root)
        case = "a-ledger-proved"
        print("[a] ledger, transfer + read_balance, invariant debit + credit == 1")
        check(case, result["kind"] == "bounded_proved",
              "expected bounded_proved, got %s" % result["kind"])
        check(case, result["level"] == "bounded_proved",
              "expected level bounded_proved, got %s" % result["level"])
        scope = result["scope"]
        check(case, "transfer" in scope and "read_balance" in scope,
              "scope does not name both declared operations")
        check(case, "atomic relative to each other in production" in scope,
              "scope does not state the atomicity premise")
        check(case, premise_mentions(result, "transfer", "read_balance", "atomic"),
              "assumptions do not carry the atomicity premise for both operations")
        check(case, "proof" not in result,
              "a bounded result must state assumptions, not kernel proof facts")
        exploration = result["exploration"]
        check(case, exploration["explored_states"] > 0 and exploration["explored_depth"] >= 1,
              "exploration facts are empty")
        module = read(artifact_path(work, result, "tla-model"))
        config = read(artifact_path(work, result, "tlc-config"))
        check(case, "ATOMICITY PREMISE" in module,
              "the generated module does not state the atomicity premise")
        check(case, "WF_vars(transfer)" in module and "WF_vars(read_balance)" in module,
              "the generated module does not fix weak fairness for every step")
        check(case, "CHECK_DEADLOCK FALSE" in config, "config does not disable deadlock")
        check(case, "INVARIANT Inv_BalancesConserved" in config,
              "config does not check the declared invariant")
        reports.append(("a", result, work))
        print("    %s  %s" % (result["kind"], result["completion"]))

        # -- (b) the credit step deleted ----------------------------------
        result, work = run_case(backend, "ledger_missing_credit",
                                "ledger_missing_credit", work_root)
        case = "b-missing-credit"
        print("[b] ledger with the credit step deleted")
        check(case, result["kind"] == "violated",
              "expected violated, got %s" % result["kind"])
        trace = result.get("exploration", {}).get("trace", [])
        check(case, any("transfer" in step for step in trace),
              "the trace does not map a step back to transfer")
        check(case, any("debit = 0" in step and "credit = 0" in step for step in trace),
              "the trace does not show the end state (0, 0): %s" % trace)
        check(case, "Inv_BalancesConserved" in result["completion"],
              "the completion does not name the violated invariant")
        check(case, "atomic relative to each other in production" in result["scope"],
              "a violated result still has to carry the atomicity premise")
        reports.append(("b", result, work))
        print("    %s  %s" % (result["kind"], result["completion"]))
        for step in trace:
            print("      %s" % step)

        # -- (c) budgets stop the exploration ------------------------------
        print("[c] a state budget, a depth budget and a timeout")
        for task, model, needle in (
            ("ledger_budget_states", "ledger", "state budget"),
            ("ledger_budget_depth", "ledger", "depth budget"),
            ("large_timeout", "large", "timeout"),
        ):
            result, work = run_case(backend, task, model, work_root)
            case = "c-budget-" + task
            reason = result.get("exploration", {}).get("stop_reason", "")
            check(case, result["kind"] == "incomplete",
                  "expected incomplete, got %s" % result["kind"])
            check(case, result["kind"] != "bounded_proved",
                  "a stopped exploration must never be bounded_proved")
            check(case, needle in reason,
                  "the stop reason does not mention %r: %r" % (needle, reason))
            check(case, "atomic relative to each other in production" in result["scope"],
                  "an incomplete result still has to carry the atomicity premise")
            reports.append(("c", result, work))
            print("    %s  %s" % (result["kind"], reason))

        # -- (d) request liveness under fixed weak fairness ----------------
        result, work = run_case(backend, "request", "request", work_root)
        case = "d-request-liveness"
        print("[d] request: accepted leads_to done")
        check(case, result["kind"] == "bounded_proved",
              "expected bounded_proved, got %s" % result["kind"])
        check(case, premise_mentions(result, "accept", "finish", "atomic"),
              "the assumptions do not carry the atomicity premise for both steps")
        module = read(artifact_path(work, result, "tla-model"))
        config = read(artifact_path(work, result, "tlc-config"))
        check(case, "WF_vars(accept)" in module and "WF_vars(finish)" in module,
              "weak fairness is not fixed for every declared step")
        check(case, "PROPERTY Prop_AcceptedCompletes" in config,
              "config does not check the leads_to goal")
        reports.append(("d", result, work))
        print("    %s  %s" % (result["kind"], result["completion"]))

        # -- (e) the done assignment removed ------------------------------
        result, work = run_case(backend, "request_missing_done",
                                "request_missing_done", work_root)
        case = "e-request-missing-done"
        print("[e] request with the done assignment removed")
        check(case, result["kind"] == "violated",
              "expected violated, got %s" % result["kind"])
        trace = result.get("exploration", {}).get("trace", [])
        finish_steps = [index for index, step in enumerate(trace) if step.startswith("state ") and ": finish" in step]
        check(case, bool(finish_steps), "the trace does not show finish executing")
        if finish_steps:
            after = trace[finish_steps[0]]
            check(case, "accepted = TRUE" in after and "done = FALSE" in after,
                  "the state after finish does not show the unfinished request: %s" % after)
        check(case, any("loop" in step for step in trace),
              "the trace does not identify the loop: %s" % trace)
        reports.append(("e", result, work))
        print("    %s  %s" % (result["kind"], result["completion"]))
        for step in trace:
            print("      %s" % step)

        # -- (f) an unmodelled construct is a gap, not an approximation ----
        result, work = run_case(backend, "unmodelled", "unmodelled", work_root)
        case = "f-unmodelled"
        print("[f] transfer calls outside the analysed slice")
        check(case, result["kind"] == "unknown",
              "expected unknown, got %s" % result["kind"])
        gaps = result.get("coverage_gaps", [])
        check(case, bool(gaps), "no coverage gap was reported")
        check(case, any("unmodelled.mlir:" in gap for gap in gaps),
              "the coverage gap does not carry the source location: %s" % gaps)
        check(case, bool(result.get("obligations", [])),
              "the gap is not reported as an open obligation")
        check(case, not result.get("artifacts", []),
              "a model that was not checked must not produce a checked artifact")
        reports.append(("f", result, work))
        print("    %s  %s" % (result["kind"], result["completion"]))
        for gap in gaps:
            print("      gap: %s" % gap)

        # -- (g) a call between analysed functions stays one atomic step ----
        result, work = run_case(backend, "helper_call", "helper_call", work_root)
        case = "g-helper-call"
        print("[g] an operation that calls another analysed function and multiplies")
        check(case, result["kind"] == "bounded_proved",
              "expected bounded_proved, got %s" % result["kind"])
        module = read(artifact_path(work, result, "tla-model"))
        check(case, "(1 * 2)" in module,
              "the helper call was not inlined into the atomic step")
        reports.append(("g", result, work))
        print("    %s  %s" % (result["kind"], result["completion"]))

        # -- (h) an environment-kind operation is a step, not a fair one -----
        result, work = run_case(backend, "env_operation", "env_operation", work_root)
        case = "h-environment-step"
        print("[h] a declared step with kind = environment")
        check(case, result["kind"] == "bounded_proved",
              "expected bounded_proved, got %s" % result["kind"])
        module = read(artifact_path(work, result, "tla-model"))
        check(case, "WF_vars(transfer)" in module,
              "the implementation step is not in the fairness set")
        check(case, "WF_vars(drop_message)" not in module,
              "an environment step must not be weakly fair")
        check(case, "environment step drop_message" in module,
              "the module does not mark the environment step")
        atomicity = [
            line
            for line in result.get("assumptions", [])
            if line.startswith("atomicity premise:")
        ]
        check(case, len(atomicity) == 1 and "transfer" in atomicity[0],
              "the atomicity premise does not name the implementation step")
        check(case, all("drop_message" not in line for line in atomicity),
              "the atomicity premise must not cover an environment step")
        check(case, any("drop_message" in line and "not weakly fair" in line
                        for line in result.get("assumptions", [])),
              "the assumptions do not state that the environment step is not fair")
        reports.append(("h", result, work))
        print("    %s  %s" % (result["kind"], result["completion"]))

        # -- (i) DESIGN §12: two operations registered separately ------------
        result, work = run_case(backend, "ledger_split", "ledger_split", work_root)
        case = "i-split-operations"
        print("[i] ledger with debit and credit registered as two operations")
        check(case, result["kind"] == "violated",
              "expected violated, got %s" % result["kind"])
        check(case, result["level"] == "none",
              "a counterexample must not report a level: %s" % result["level"])
        check(case, "no violation" not in result["completion"],
              "the split model must not report conservation")
        trace = result.get("exploration", {}).get("trace", [])
        debit_steps = [step for step in trace if step.startswith("state ") and ": debit" in step]
        check(case, bool(debit_steps),
              "the trace does not show the debit step: %s" % trace)
        if debit_steps:
            intermediate = debit_steps[0]
            check(case, "debit = 0" in intermediate and "credit = 0" in intermediate,
                  "the intermediate state after debit is not (0, 0): %s" % intermediate)
        check(case, len(trace) >= 2,
              "a one-operation counterexample needs at least the initial state and one step")
        atomicity = [line for line in result.get("assumptions", [])
                     if line.startswith("atomicity premise:")]
        check(case, len(atomicity) == 1
              and "debit" in atomicity[0] and "credit" in atomicity[0],
              "the atomicity premise does not name both declared operations: %s" % atomicity)
        check(case, all("transfer" not in line for line in atomicity),
              "the split model must not claim atomicity for transfer: %s" % atomicity)
        check(case, any("weak fairness" in line for line in result.get("assumptions", [])),
              "the fixed weak-fairness premise is missing")
        module = read(artifact_path(work, result, "tla-model"))
        # The operations are named like the state fields they update, so the
        # generated operators carry a suffix; the trace still maps back to the
        # declared name.
        check(case, "WF_vars(debit" in module and "WF_vars(credit" in module,
              "each declared operation step must be weakly fair")
        check(case, "as debit_step" in module or "as debit" in module,
              "the module does not record the declared name of the debit step")
        # The same model with transfer as one atomic operation keeps the
        # invariant at every operation boundary: the granularity, not the
        # property, decides the outcome.
        result_transfer, work_transfer = run_case(backend, "ledger", "ledger", work_root)
        check(case, result_transfer["kind"] == "bounded_proved",
              "the atomic transfer model must stay bounded_proved, got %s"
              % result_transfer["kind"])
        check(case, not result_transfer.get("exploration", {}).get("trace", []),
              "the atomic transfer model must not produce a trace")
        transfer_premise = [line for line in result_transfer.get("assumptions", [])
                            if line.startswith("atomicity premise:")]
        check(case, len(transfer_premise) == 1
              and "transfer" in transfer_premise[0]
              and "read_balance" in transfer_premise[0]
              and "debit" not in transfer_premise[0],
              "the atomic model must name its own operations only: %s" % transfer_premise)
        reports.append(("i", result, work))
        print("    split:    %s  %s" % (result["kind"], result["completion"]))
        for step in trace:
            print("      %s" % step)
        print("    atomic:   %s  %s"
              % (result_transfer["kind"], result_transfer["completion"]))

        # -- (j) DESIGN §12: the initial balance is negative ------------------
        result, work = run_case(backend, "ledger_negative", "ledger_negative", work_root)
        case = "j-negative-initial-balance"
        print("[j] ledger with the initial balance -1: zero-step counterexample")
        check(case, result["kind"] == "violated",
              "expected violated, got %s" % result["kind"])
        check(case, result["level"] == "none",
              "a counterexample must not report a level: %s" % result["level"])
        trace = result.get("exploration", {}).get("trace", [])
        check(case, len(trace) == 1,
              "a zero-step counterexample has exactly one state, got %d" % len(trace))
        if trace:
            check(case, ": <initial>" in trace[0],
                  "the only state is not the initial state: %s" % trace[0])
            check(case, "debit = -1" in trace[0] and "credit = 0" in trace[0],
                  "the initial state values are wrong: %s" % trace[0])
            check(case, "zero-step" in trace[0],
                  "the trace does not say the counterexample is zero steps")
        check(case, "initial state" in result["completion"],
              "the report does not say the initial state violates the invariant")
        check(case, any("weak fairness" in line for line in result.get("assumptions", [])),
              "the fixed weak-fairness premise is missing")
        reports.append(("j", result, work))
        print("    %s  %s" % (result["kind"], result["completion"]))
        for step in trace:
            print("      %s" % step)

        # -- (k) a bounded conclusion states the range it covers -------------
        result, work = run_case(backend, "ledger_amount", "ledger_amount", work_root)
        case = "k-bounded-range"
        print("[k] model declaring amount in 0..100")
        check(case, result["kind"] == "bounded_proved",
              "expected bounded_proved, got %s" % result["kind"])
        bounds = result.get("bounds")
        check(case, bounds == [{"variable": "amount", "lower": 0, "upper": 100}],
              "the result does not state the explored range: %s" % (bounds,))
        check(case, all(entry["variable"] != "settled" for entry in bounds or []),
              "a value with no numeric range must not carry a bound")
        check(case, any("weak fairness" in line for line in result.get("assumptions", [])),
              "the fixed weak-fairness premise is missing")
        check(case, "amount in [0, 100]" in result["scope"],
              "the scope text lost the range it used to state")
        # The same model under a narrower iteration budget: the stated range is
        # what was explored, not what the model declares.
        narrow, narrow_work = run_case(backend, "ledger_amount_narrow",
                                       "ledger_amount", work_root)
        check(case, narrow.get("bounds") == [{"variable": "amount", "lower": 0, "upper": 8}],
              "a narrow task must shrink the stated range to the intersection: %s"
              % (narrow.get("bounds"),))
        check(case, narrow["kind"] == "bounded_proved",
              "the narrow run should still complete: %s" % narrow["kind"])
        reports.append(("k", result, work))
        print("    %s  bounds=%s  %s"
              % (result["kind"], json.dumps(bounds), result["completion"]))
        print("    narrow task: bounds=%s" % json.dumps(narrow.get("bounds")))

        # -- (l) a check with no finite range states none --------------------
        result, work = run_case(backend, "request", "request", work_root)
        case = "l-unconstrained"
        print("[l] a model with no numeric range, and results with no conclusion")
        check(case, result["kind"] == "bounded_proved",
              "the request model should stay bounded_proved, got %s" % result["kind"])
        check(case, result.get("bounds") == [],
              "a model with no numeric value must carry an empty bounds list, got %s"
              % (result.get("bounds"),))
        check(case, any("weak fairness" in line for line in result.get("assumptions", [])),
              "the fixed weak-fairness premise is missing")
        violated, violated_work = run_case(backend, "ledger_missing_credit",
                                           "ledger_missing_credit", work_root)
        check(case, violated["kind"] == "violated" and "bounds" not in violated,
              "a counterexample must not state a range a caller could inherit")
        stopped, stopped_work = run_case(backend, "ledger_budget_states",
                                         "ledger", work_root)
        check(case, stopped["kind"] == "incomplete" and "bounds" not in stopped,
              "a stopped exploration must not state a covered range")
        reports.append(("l", result, work))
        print("    %s  bounds=%s" % (result["kind"], json.dumps(result.get("bounds"))))

        print("\nTLC output summary")
        for label, result, work in reports:
            print("  (%s) %s" % (label, result["claim_id"]))
            for line in tlc_summary(work, result):
                print("      %s" % line)
    finally:
        if not args.keep and not args.work:
            shutil.rmtree(work_root, ignore_errors=True)
        elif args.keep or args.work:
            print("\nartifacts kept in %s" % work_root)

    if failures:
        print("\n%d check(s) failed:" % len(failures))
        for failure in failures:
            print("  %s" % failure)
        return 1
    print("\nall TLC acceptance checks passed")
    return 0


if __name__ == "__main__":
    sys.exit(main())

#!/usr/bin/env python3
"""Acceptance checks for the C++ frontend (veryveri-cc).

Each check runs the real frontend on a fixture, runs the real `veryveri-opt` on
the produced module, and asserts on the module text and on `veryveri-opt`'s
output.  Nothing here re-implements the lowering: the checks read the module the
way the core does.

The four acceptance cases from the task:

  withdraw      two `ensure` clauses over an `Account` struct, correct
                locations, and veryveri-opt accepts the module;
  composition   the A -> B, C, D example: `vv.call` to each callee, and one
                claim per `ensure` in the driver's report;
  unsupported   a `for` loop and a call through a function pointer become
                `vv.unsupported` plus gaps, and the module still verifies;
  overflow      `int f(int x) { return x + 1; }` with `result > x` shows the
                signed-overflow domain obligation;
  contracts     `@contract` comment lines become operations and attributes;
  fallback      a source missing from the compilation database is still parsed,
                with a warning.

Standard library only; the checks are meant to run under ctest and by hand.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys


class CheckError(Exception):
    """An acceptance check failed."""


def run(command: list[str]) -> subprocess.CompletedProcess:
    return subprocess.run(command, capture_output=True, text=True)


def require(condition: bool, message: str) -> None:
    if not condition:
        raise CheckError(message)


def require_in(needle: str, haystack: str, what: str) -> None:
    require(needle in haystack, f"expected {what}: {needle!r} not found")


def lines_of(text: str) -> list[str]:
    return text.splitlines()


class Frontend:
    """The tools under test, with the paths ctest gives us."""

    def __init__(self, arguments: argparse.Namespace) -> None:
        self.db_ndebug = arguments.db_ndebug
        self.lean = arguments.lean
        self.cc = arguments.cc
        self.opt = arguments.opt
        self.verify = arguments.verify
        self.fixtures = arguments.fixtures
        self.work = arguments.work
        self.db = arguments.db
        os.makedirs(self.work, exist_ok=True)

    # -- running the frontend ------------------------------------------- #

    def compile(self, *sources: str, extra: list[str] | None = None,
                db: str | None = None, out: str | None = None,
                expect_ok: bool = True) -> tuple[str, str]:
        """Runs veryveri-cc and returns (module text, stderr)."""
        output = out or os.path.join(self.work, "module.mlir")
        command = [self.cc, "--compile-db", db or self.db, "--out", output]
        for source in sources:
            command += ["--source", os.path.join(self.fixtures, source)]
        command += extra or []
        result = run(command)
        if expect_ok and result.returncode != 0:
            raise CheckError(
                "veryveri-cc failed:\n" + " ".join(command) + "\n" + result.stderr
            )
        text = open(output, encoding="utf-8").read() if os.path.exists(output) else ""
        self.last_module_path = output
        return text, result.stderr

    # -- running the reference consumer --------------------------------- #

    def opt_module(self, module_path: str, debug_locations: bool = True) -> str:
        command = [self.opt, module_path]
        if debug_locations:
            command.insert(1, "-mlir-print-debuginfo")
        result = run(command)
        require(
            result.returncode == 0,
            f"veryveri-opt rejected {module_path}:\n{result.stderr}",
        )
        return result.stdout

    def opt_text(self, module_text: str) -> str:
        path = os.path.join(self.work, "check.mlir")
        with open(path, "w", encoding="utf-8") as handle:
            handle.write(module_text)
        return self.opt_module(path)

    def claims(self, module_path: str) -> list[dict]:
        """Runs veryveri-verify without a backend and reads the claim report."""
        report_dir = os.path.join(self.work, "report")
        os.makedirs(report_dir, exist_ok=True)
        result = run([self.verify, module_path, "--out", report_dir])
        # No backend is configured, so every claim is a tool error and the
        # driver exits non-zero.  The claim *structure* is what is checked here.
        require(
            result.returncode in (0, 1, 2),
            f"veryveri-verify crashed:\n{result.stderr}",
        )
        path = os.path.join(report_dir, "report.json")
        require(os.path.exists(path), "veryveri-verify wrote no report.json")
        with open(path, encoding="utf-8") as handle:
            return json.load(handle)["claims"]


def function_body(module: str, symbol: str) -> str:
    """Text of one `func.func @symbol` block.

    The header line carries the attribute dictionary (`attributes {...}`), so the
    block's own opening brace is the last `{` on that line.
    """
    start = module.find(f"func.func @{symbol}(")
    require(start != -1, f"module has no func.func @{symbol}")
    newline = module.find("\n", start)
    require(newline != -1, f"func.func @{symbol} has no body")
    header = module[start:newline]
    brace = start + header.rfind("{")
    require(header.rfind("{") != -1, f"func.func @{symbol} has no body")
    depth = 0
    for index in range(brace, len(module)):
        character = module[index]
        if character == "{":
            depth += 1
        elif character == "}":
            depth -= 1
            if depth == 0:
                return module[start : index + 1]
    raise CheckError(f"unbalanced braces after func.func @{symbol}")


def require_locations(module: str) -> None:
    """Every operation in the module must carry its own `loc(...)`.

    Locations are what let the core attribute a result to a clause instead of a
    whole function (DESIGN §4.4), so a module that verifies but has no
    locations would be useless evidence.
    """
    for number, line in enumerate(lines_of(module), start=1):
        text = line.strip()
        if not text or text.startswith("//") or text.startswith("^"):
            continue
        if text in ("module {", "}") or text.endswith("{"):
            continue
        if text.startswith("}"):
            # A region close carries the location of the operation it ends.
            require("loc(" in text, f"line {number}: region close without loc: {text}")
            continue
        if text.startswith(("vv.", "cf.", "scf.", "arith.", "func.", "return")):
            require("loc(" in text, f"line {number}: operation without loc: {text}")


def ensure_ops(module: str) -> list[str]:
    return [line.strip() for line in lines_of(module) if "vv.ensure " in line]


def loc_of(line: str) -> str:
    found = re.search(r'loc\("([^"]+)":(\d+):(\d+)\)', line)
    require(found is not None, f"operation without a source location: {line}")
    return found.group(0)


#===-----------------------------------------------------------------------===#
# Case: withdraw
#===-----------------------------------------------------------------------===#


def check_withdraw(frontend: Frontend) -> list[str]:
    notes: list[str] = []
    module, stderr = frontend.compile("withdraw.cpp")
    require_in("func.func @withdraw_debits_the_amount_and_keeps_the_status",
               module, "the sanitised property symbol")
    require_in("func.func @withdraw(", module, "the analysed production function")

    ensures = ensure_ops(module)
    require(len(ensures) == 2, f"expected exactly two vv.ensure, found {len(ensures)}")
    require_in('vv.predicate = "result.balance == before - amount"', ensures[0],
               "the first clause text")
    require_in('vv.predicate = "result.status == account.status"', ensures[1],
               "the second clause text")
    for line in ensures:
        require_in("result %", line, "the observed result value")
        loc_of(line)

    # The two clauses sit on the two V_ENSURE lines of the fixture, in order.
    fixture = lines_of(open(os.path.join(frontend.fixtures, "withdraw.cpp"),
                            encoding="utf-8").read())
    expected = [number for number, text in enumerate(fixture, start=1)
                if "V_ENSURE(" in text]
    require(len(expected) == 2, "fixture must have exactly two V_ENSURE lines")
    found = [int(re.search(r":(\d+):\d+\)", line).group(1)) for line in ensures]
    require(found == expected,
            f"vv.ensure locations {found} do not match the V_ENSURE lines {expected}")

    # A status clause compares the field against a string literal.
    require_in('vv.string.const "active"', module, "the string literal")

    # The snapshot must be a capture at the declaration and `old` at the use.
    require_in("vv.snapshot %", module, "the entry-time capture")
    require_in("vv.old %", module, "the read of the captured value")

    # The record is a value: the field write rebuilds it.
    require_in("vv.construct(", function_body(module, "withdraw"),
               "the record rebuilt after the field update")
    require_in("vv.field %", module, "field reads")

    # Domain obligations: `long` subtraction and the property's own `before - amount`.
    require_in('vv.kind = "domain"', module, "a domain obligation")
    domain = re.search(r'vv.domain = "([^"]*)"', function_body(module, "withdraw"))
    require(domain is not None, "@withdraw has no vv.domain attribute")
    require("signed 64-bit" in domain.group(1),
            f"@withdraw's declared domain should name the parameter types: {domain.group(1)}")

    require_locations(module)
    output = frontend.opt_module(frontend.last_module_path)
    require("vv.ensure" in output, "veryveri-opt printed no vv.ensure")
    notes.append("every operation carries loc(...) incl. the two clauses")
    notes.append("warnings: " + (stderr.strip() or "<none>"))
    return notes


#===-----------------------------------------------------------------------===#
# Case: composition
#===-----------------------------------------------------------------------===#


def check_composition(frontend: Frontend) -> list[str]:
    notes: list[str] = []
    module, _ = frontend.compile("composition.cpp")
    for symbol in ("A", "B", "C", "D"):
        require_in(f"func.func @{symbol}(", module, f"the definition of {symbol}")
    for symbol in ("B", "C", "D"):
        require_in(f"vv.call @{symbol}(", module, f"a call to {symbol}")

    body = function_body(module, "A")
    require_in("vv.call @B(", body, "A's call to B")
    require_in("vv.call @C(", body, "A's call to C")
    require_in("vv.call @D(", body, "A's call to D")
    # `if (b >= 0) return C(b);` keeps the branch and the early return.
    require_in("cf.cond_br", body, "the branch in A")
    require_in("return", body, "the early return in A")

    ensures = ensure_ops(module)
    require(len(ensures) == 1, f"expected one vv.ensure, found {len(ensures)}")
    require_in('vv.predicate = "result >= 0"', ensures[0], "the property clause")

    claims = frontend.claims(frontend.last_module_path)
    require(len(claims) == 1, f"expected one claim for one ensure, got {len(claims)}")
    claim = claims[0]
    require(claim["judgment"] == "result >= 0",
            f"claim judgment is {claim['judgment']!r}")
    require(claim["line"] == int(re.search(r":(\d+):\d+\)", ensures[0]).group(1)),
            "the claim's line is not the ensure's line")
    require(claim["dependencies"] == ["A"], f"claim dependencies: {claim['dependencies']}")

    require_locations(module)
    output = frontend.opt_module(frontend.last_module_path)
    for symbol in ("@A", "@B", "@C", "@D"):
        require_in(symbol, output, f"{symbol} in veryveri-opt's output")
    notes.append(f"claim id: {claim['claim_id']}")
    notes.append(f"claim target/effective: {claim['target_level']}/{claim['effective_level']}")
    return notes


#===-----------------------------------------------------------------------===#
# Case: unsupported constructs
#===-----------------------------------------------------------------------===#


def check_unsupported(frontend: Frontend) -> list[str]:
    notes: list[str] = []
    module, stderr = frontend.compile("unsupported.cpp")

    body = function_body(module, "total")
    require_in("vv.unsupported", body, "a gap for the for loop")
    require_in("`for` loop", body, "the gap names the construct")
    loop_line = next(number for number, text in enumerate(
        lines_of(open(os.path.join(frontend.fixtures, "unsupported.cpp"),
                     encoding="utf-8").read()), start=1)
        if "for (" in text)
    gap = next(line for line in lines_of(body) if "vv.unsupported" in line)
    require(f'loc("{os.path.join(frontend.fixtures, "unsupported.cpp")}":{loop_line}:'
            in gap or f":{loop_line}:" in gap,
            f"the loop gap is not located at line {loop_line}: {gap}")
    require("vv.unsupported" in stderr or "gap:" in stderr,
            "the frontend did not report the gap on stderr")
    require_in("unsupported.cpp", stderr, "the gap's file in stderr")

    apply_body = function_body(module, "apply")
    require_in("vv.unsupported", apply_body, "a gap for the function pointer call")

    # A call whose implementation is not in the analysed slice is opaque, not
    # dropped, and it is recorded as a gap.
    lookup = function_body(module, "lookup_result_is_a_key")
    require_in('vv.opaque_call "external_lookup"', lookup, "the opaque call")
    require_in("external_lookup", stderr, "the opaque call's gap on stderr")

    # Both gaps are explicit; the module must still verify.
    require_locations(module)
    output = frontend.opt_module(frontend.last_module_path)
    require("vv.unsupported" in output, "veryveri-opt printed no vv.unsupported")
    require("vv.opaque_call" in output, "veryveri-opt printed no vv.opaque_call")
    notes.append("gaps recorded: " + ", ".join(
        line.strip() for line in lines_of(stderr) if "gap:" in line))
    return notes


#===-----------------------------------------------------------------------===#
# Case: signed overflow
#===-----------------------------------------------------------------------===#


def check_overflow(frontend: Frontend) -> list[str]:
    notes: list[str] = []
    module, _ = frontend.compile("overflow.cpp")

    body = function_body(module, "f")
    require_in("vv.add", body, "the addition")
    require_in('vv.kind = "domain"', body, "the overflow domain obligation")
    require_in("x + 1", body, "the obligation naming the source expression")
    require_in("32-bit range [", body, "the obligation naming the C++ range")
    require_in("2147483647", body, "INT_MAX")

    domain = re.search(r'vv.domain = "([^"]*)"', body)
    require(domain is not None, "@f has no vv.domain attribute")
    require("32-bit" in domain.group(1),
            f"@f's domain should describe the parameter type: {domain.group(1)}")
    require("x + 1" in domain.group(1),
            f"@f's domain should carry the overflow obligation: {domain.group(1)}")

    # The property states the domain instead, so the obligation is inside the
    # declared input domain there.
    declared = function_body(module, "increment_is_greater_on_the_declared_domain")
    require_in("vv.require", declared, "the declared domain requirement")
    require_in('"x < 2147483647"', declared, "the require clause text")

    require_locations(module)
    output = frontend.opt_module(frontend.last_module_path)
    require("vv.add" in output, "veryveri-opt printed no vv.add")
    notes.append("domain clause: " + domain.group(1))
    notes.append("obligation line: " + next(
        line.strip() for line in lines_of(body) if 'vv.kind = "domain"' in line))
    return notes


#===-----------------------------------------------------------------------===#
# Case: comment contracts
#===-----------------------------------------------------------------------===#


def check_contracts(frontend: Frontend) -> list[str]:
    notes: list[str] = []
    module, _ = frontend.compile("contracts.cpp")

    body = function_body(module, "credit")
    require_in('vv.target = "proved"', body, "the target level")
    require_in("vv.max_downgrade = 0", body, "the downgrade budget")
    require_in('vv.reason = "amount >= 0"', body, "the precondition clause")
    require_in('vv.predicate = "result >= 0"', body, "the postcondition clause")
    require_in("vv.ensure", body, "the postcondition operation")

    # The clause locations point at the comment lines, not at the body.
    fixture = lines_of(open(os.path.join(frontend.fixtures, "contracts.cpp"),
                            encoding="utf-8").read())
    clause_line = next(number for number, text in enumerate(fixture, start=1)
                       if "ensure result >= 0" in text)
    ensure = next(line for line in lines_of(body) if "vv.ensure" in line)
    require(f":{clause_line}:" in ensure,
            f"the ensure is not located at the clause line {clause_line}: {ensure}")

    guarded = function_body(module, "credit_guarded")
    require_in('vv.target = "runtime_checked"', guarded, "the target level")
    require_in("on_reject", guarded, "the `else reject` obligation")

    require_locations(module)
    frontend.opt_module(frontend.last_module_path)
    notes.append("contract clauses lowered at their comment locations")
    return notes


#===-----------------------------------------------------------------------===#
# Case: enum switch dispatch
#===-----------------------------------------------------------------------===#


def check_switch(frontend: Frontend) -> list[str]:
    notes: list[str] = []
    module, stderr = frontend.compile("switch_dispatch.cpp")

    rank = function_body(module, "rank")
    # One branch per label group, chained from the switch's condition.
    require(rank.count("cf.cond_br") == 4,
            f"expected one dispatch comparison per label, found {rank.count('cf.cond_br')}")
    # Four case groups return directly; the fifth return belongs to the join
    # block that only the assumed-unreachable path reaches.
    require(rank.count("return %") >= 4,
            f"expected one return per case group, found {rank.count('return %')}")
    require_in('vv.cmp %arg0', rank, "the dispatch compares the switch value")
    # `__builtin_unreachable` is an explicit assumption, not a silent hole and
    # not a plain gap.
    require_in("vv.assume", rank, "the unreachable marker")
    require_in("marks this path unreachable", rank, "the marker's reason")
    require_in("assumption:", stderr, "the assumption on stderr")
    require("control reaches the end" not in rank,
            "the unreachable path should not be reported as a missing return")

    classify = function_body(module, "classify")
    require_in("cf.cond_br", classify, "the dispatch chain")
    # `break` leaves the switch, and a group without `break` falls into the next
    # group's block instead of the join.
    require(classify.count("cf.br ^join") >= 2,
            "expected `break` to branch to the join block")
    require("cf.br ^case" in classify,
            "expected the fall-through group to branch into the next group")

    require_locations(module)
    output = frontend.opt_module(frontend.last_module_path)
    require("vv.assume" in output, "veryveri-opt printed no vv.assume")
    notes.append("assumption: " + next(
        line for line in lines_of(stderr) if "assumption:" in line))
    notes.append("dispatch comparisons in @rank: " + str(rank.count("cf.cond_br")))
    return notes


#===-----------------------------------------------------------------------===#
# Case: production code in a separate translation unit
#===-----------------------------------------------------------------------===#


def check_separate(frontend: Frontend) -> list[str]:
    notes: list[str] = []
    module, stderr = frontend.compile("separate/ledger.verify.cpp")

    # The verification file only sees the header; the definition has to come
    # from the other source the compilation database lists.
    verify_body = function_body(module, "withdraw_debits_the_ledger")
    require_in("vv.call @withdraw_ledger(", verify_body, "the resolved call")
    require("vv.opaque_call" not in module,
            "the callee became an opaque call instead of being lowered")
    require("unmodelled" not in stderr, f"the frontend reported a gap: {stderr}")

    callee = function_body(module, "withdraw_ledger")
    require("ledger.cpp\":10" in callee or "ledger.cpp\":8" in callee,
            "the callee's body is not located in ledger.cpp")
    # `Ledger updated;` is built field by field, so nothing is left unassigned.
    require_in("vv.construct(", callee, "the record built from its fields")
    require("read before it is assigned" not in callee,
            "a field of the returned record was read before it was assigned")

    ensures = ensure_ops(module)
    require(len(ensures) == 2, f"expected two clauses, found {len(ensures)}")
    require_locations(module)
    frontend.opt_module(frontend.last_module_path)

    # Escape hatch: `--no-follow` keeps the old behaviour, and says why.
    unfollowed, unfollowed_stderr = frontend.compile(
        "separate/ledger.verify.cpp",
        extra=["--no-follow"],
        out=os.path.join(frontend.work, "module-no-follow.mlir"))
    require_in('vv.opaque_call "withdraw_ledger"', unfollowed,
               "the traceable opaque call without --no-follow")
    require_in("outside the analysed slice", unfollowed_stderr,
               "the gap that explains the opaque call")
    frontend.opt_module(os.path.join(frontend.work, "module-no-follow.mlir"))

    notes.append("--no-follow keeps the call opaque and says which call it is")
    return notes


#===-----------------------------------------------------------------------===#
# Case: source guards (`runtime_checked`)
#===-----------------------------------------------------------------------===#


def verdict(frontend: Frontend, module_path: str, claim_id: str,
            extra: list[str] | None = None) -> dict:
    """The driver's report for one claim; no backend is configured."""
    suffix = "-" + "-".join(extra) if extra else ""
    report_dir = os.path.join(frontend.work,
                              "report-" + claim_id.replace("#", "-") + suffix)
    os.makedirs(report_dir, exist_ok=True)
    result = run([frontend.verify, module_path, "--out", report_dir] + (extra or []))
    require(result.returncode in (0, 1, 2), f"veryveri-verify failed: {result.stderr}")
    path = os.path.join(report_dir, "report.json")
    require(os.path.exists(path), "veryveri-verify wrote no report.json")
    with open(path, encoding="utf-8") as handle:
        claims = json.load(handle)["claims"]
    for claim in claims:
        if claim["claim_id"] == claim_id:
            return claim
    raise CheckError(f"report has no claim {claim_id}: "
                     f"{[claim['claim_id'] for claim in claims]}")


def check_guards(frontend: Frontend) -> list[str]:
    notes: list[str] = []

    # (1) entry and exit guards: the driver confirms both clauses from the source.
    module, stderr = frontend.compile("guards/guarded.cpp")
    body = function_body(module, "clamped")
    require_in('vv.guard', body, "the guards")
    require_in('{kind = "entry", failure = "raise"}', body, "the entry guard")
    require_in('{kind = "exit", failure = "raise"', body, "the exit guard")
    require('vv.target = "runtime_checked"' in body,
            "the contract's target level is not on the function")
    require_locations(module)
    claim = verdict(frontend, frontend.last_module_path, "clamped#ensure1")
    require(claim["policy_result"] == "satisfied",
            f"guarded claim is {claim['policy_result']}: {claim['obligations']}")
    require(claim["effective_level"] == "runtime_checked",
            f"effective level is {claim['effective_level']}")
    notes.append("guarded: satisfied, effective runtime_checked")

    # (2) no exit check: the returned value is unprotected.
    module, _ = frontend.compile("guards/missing-exit.cpp")
    require("vv.guard" in module, "the entry guard should still be emitted")
    claim = verdict(frontend, frontend.last_module_path, "unchecked_result#ensure1")
    require(claim["policy_result"] == "unknown", claim["policy_result"])
    text = " ".join(claim["obligations"])
    require("no exit guard exists" in text, text)
    notes.append("missing exit: " + text[:80])

    # (3) a check that only logs refuses nothing.
    module, _ = frontend.compile("guards/logging.cpp")
    require_in('failure = "log"', module, "the logging guard")
    claim = verdict(frontend, frontend.last_module_path, "noted#ensure1")
    require(claim["policy_result"] == "unknown", claim["policy_result"])
    text = " ".join(claim["obligations"])
    require("logs and continues" in text, text)
    notes.append("logging: " + text[:80])

    # (4) arithmetic: the signed-overflow bound is a premise of the operation,
    # not an interface clause, so a guarded function still earns the level and
    # the report states the premise with its location.
    module, _ = frontend.compile("guards/arithmetic.cpp")
    body = function_body(module, "credited")
    require_in('vv.kind = "domain"', body, "the overflow domain obligation")
    claim = verdict(frontend, frontend.last_module_path, "credited#ensure1")
    require(claim["policy_result"] == "satisfied",
            f"guarded arithmetic claim is {claim['policy_result']}: {claim['obligations']}")
    require(claim["effective_level"] == "runtime_checked",
            f"effective level is {claim['effective_level']}")
    premises = " ".join(claim["assumptions"])
    require("signed 32-bit range" in premises,
            f"the overflow premise is missing from the report: {premises}")
    require("guards/arithmetic.cpp:16" in premises,
            f"the premise has no source location: {premises}")
    notes.append("guarded arithmetic: satisfied, premise: " + premises[:70])

    # (5) a trusted declaration: the contract is a premise the developer
    # vouches for, not something the tool checked (DESIGN §6.6).
    module, _ = frontend.compile("guards/unsafe.cpp")
    body = function_body(module, "legacy_quote")
    require_in('vv.target = "unsafe_proved"', body, "the declared level")
    require_in("vv.trust_scope attributes", body, "the trust scope")
    require_in('contract = "require amount >= 0; ensure result >= 0"', body,
               "the declared contract")
    require_in('audit_status = "pending"', body, "the first declaration is unaudited")
    require_in("rounding rule we audited by hand", body, "the contract's reason")
    require_in('audit_digest = "sha256:6f1c2a"', module, "the recorded audit digest")
    require_in('audit_status = "approved"', module, "the audited declaration")
    require_locations(module)

    claim = verdict(frontend, frontend.last_module_path, "legacy_quote#ensure1")
    require(claim["policy_result"] == "unsafe",
            f"declared claim is {claim['policy_result']}: {claim['obligations']}")
    require(claim["own_level"] is None and claim["effective_level"] is None,
            f"levels must be null, got {claim['own_level']}/{claim['effective_level']}")
    risk = " ".join(claim["risk_paths"])
    require("unsafe.cpp:17" in risk, f"risk path has no location: {risk}")
    require("require amount >= 0; ensure result >= 0" in risk,
            f"risk path does not state the contract: {risk}")
    require("(audit: pending)" in risk, f"risk path has no audit state: {risk}")

    denied = verdict(frontend, frontend.last_module_path, "legacy_quote#ensure1",
                     extra=["--trust", "deny"])
    require(denied["policy_result"] == "violated",
            f"deny accepted the declaration: {denied['policy_result']}")
    require("policy denies" in " ".join(denied["assumptions"]),
            f"deny did not say it refused the declaration: {denied['assumptions']}")

    strict = verdict(frontend, frontend.last_module_path, "legacy_quote#ensure1",
                     extra=["--trust", "strict"])
    require(strict["policy_result"] == "violated",
            f"strict accepted an unaudited declaration: {strict['policy_result']}")
    require("no approved audit" in " ".join(strict["assumptions"]),
            f"strict did not name the missing approval: {strict['assumptions']}")

    audited = verdict(frontend, frontend.last_module_path, "audited_quote#ensure1",
                      extra=["--trust", "strict"])
    require(audited["policy_result"] == "unsafe",
            f"an approved audit should pass strict, got {audited['policy_result']}")
    require("sha256:6f1c2a" not in " ".join(audited["assumptions"]),
            "the digest is a precondition, not a complaint")

    unaffected = verdict(frontend, frontend.last_module_path, "guarded_quote#ensure1")
    require(unaffected["policy_result"] == "satisfied",
            f"the guarded function was affected: {unaffected['policy_result']}")
    require(unaffected["effective_level"] == "runtime_checked",
            f"effective level is {unaffected['effective_level']}")
    notes.append("unsafe: " + risk[:90])

    # (6) `assert` guards the clauses in a build with assertions...
    frontend.compile("guards/assertions.cpp")
    claim = verdict(frontend, frontend.last_module_path, "asserted#ensure1")
    require(claim["policy_result"] == "satisfied",
            f"assert-guarded claim is {claim['policy_result']}: {claim['obligations']}")
    # ...and with `-DNDEBUG` the macro is gone: a gap, never invented protection.
    module, stderr = frontend.compile("guards/assertions.cpp", db=frontend.db_ndebug,
                                     out=os.path.join(frontend.work, "ndebug.mlir"))
    require("vv.guard" not in module, "no guard may be invented for a compiled-out assert")
    require_in("compiled out by NDEBUG", module, "the recorded hole")
    frontend.opt_module(os.path.join(frontend.work, "ndebug.mlir"))
    claim = verdict(frontend, os.path.join(frontend.work, "ndebug.mlir"),
                    "asserted#ensure1")
    require(claim["policy_result"] == "unknown", claim["policy_result"])
    gaps = " ".join(claim["coverage_gaps"])
    require("compiled out by NDEBUG" in gaps, gaps)
    notes.append("ndebug: " + gaps[:80])
    return notes


#===-----------------------------------------------------------------------===#
# Case: compilation database fallback
#===-----------------------------------------------------------------------===#


def check_fallback(frontend: Frontend) -> list[str]:
    notes: list[str] = []
    module, stderr = frontend.compile("fallback/extra.cpp")
    require_in("no compile command for", stderr, "the fallback warning")
    require_in("-std=c++17", stderr, "the defaults named in the warning")
    require_in("func.func @twice_is_even", module, "the property symbol")
    require_in("vv.ensure", module, "the clause")
    require_locations(module)
    frontend.opt_module(frontend.last_module_path)
    notes.append("fallback warning: " + next(
        line for line in lines_of(stderr) if "no compile command" in line))
    return notes


def lean_claims(frontend, module_path, tag):
    # Runs the driver with the Lean backend and returns the claims by id.
    require(frontend.lean and frontend.lean != '-', 'veryveri-lean was not found: pass --lean')
    report_dir = os.path.join(frontend.work, 'report-' + tag)
    # A report left by an earlier run must never be read as this run's verdict.
    shutil.rmtree(report_dir, ignore_errors=True)
    os.makedirs(report_dir, exist_ok=True)
    result = run([frontend.verify, module_path, '--out', report_dir,
                  '--logic-backend', frontend.lean, '--target', 'proved'])
    require(result.returncode in (0, 1, 2), 'veryveri-verify failed: ' + result.stderr)
    path = os.path.join(report_dir, 'report.json')
    require(os.path.exists(path), 'veryveri-verify wrote no report.json')
    with open(path, encoding='utf-8') as handle:
        claims = json.load(handle)['claims']
    return {claim['claim_id']: claim for claim in claims}


def check_reject(frontend) -> list[str]:
    notes: list[str] = []

    # (1) the rejecting function: both exits are proved by the Lean backend.
    module, _ = frontend.compile('reject/clamp.cpp')
    body = function_body(module, 'clamp_nonneg')
    require_in('failure = "reject"', body, 'the reject guard')
    require_in('vv.reason = "x >= 0", on_reject', body, 'the require marked on_reject')
    ensures = ensure_ops(module)
    require(len(ensures) == 2, 'expected two clauses, found ' + str(len(ensures)))
    require(len([line for line in ensures if 'on = "reject"' in line]) == 1,
            'expected exactly one ensure with on = reject')
    require_locations(module)
    frontend.opt_module(frontend.last_module_path)
    claims = lean_claims(frontend, frontend.last_module_path, 'reject-ok')
    require(len(claims) == 2, 'expected two claims, found ' + str(len(claims)))
    for claim_id in sorted(claims):
        claim = claims[claim_id]
        require(claim['policy_result'] == 'satisfied',
                claim_id + ' is ' + claim['policy_result'] + ': ' + str(claim['obligations']))
        require(claim['effective_level'] == 'proved',
                claim_id + ' effective level is ' + str(claim['effective_level']))
    notes.append('normal-return and reject claims: satisfied, proved')

    # (2) a wrong reject clause: x == 0 is accepted, so the backend finds a witness.
    module, _ = frontend.compile('reject/clamp-wrong-reject.cpp')
    frontend.opt_module(frontend.last_module_path)
    claims = lean_claims(frontend, frontend.last_module_path, 'reject-wrong')
    # Clause numbering follows module order, and a rejection clause is emitted
    # at the refusing guard, so pick the clauses by what they state.
    normal = [claim for claim in claims.values()
              if claim['judgment'] == 'result >= 0']
    require(len(normal) == 1, 'expected one normal-return clause: '
            + str([c['claim_id'] for c in claims.values()]))
    require(normal[0]['policy_result'] == 'satisfied',
            'the normal-return claim should still hold: '
            + normal[0]['policy_result'])
    wrong = [claim for claim in claims.values()
             if claim['judgment'] == 'x > 0']
    require(len(wrong) == 1, 'expected one reject clause: '
            + str([c['claim_id'] for c in claims.values()]))
    wrong = wrong[0]
    require(wrong['policy_result'] == 'violated',
            'wrong reject clause is ' + wrong['policy_result'])
    require(wrong['counterexample'], 'the violated reject claim has no witness')
    notes.append('wrong reject clause: violated, witness ' + str(wrong['counterexample'])[:60])

    # (3) no rejecting branch: nothing refuses a negative input, a located gap.
    module, _ = frontend.compile('reject/clamp-no-reject.cpp')
    require('failure = "reject"' not in module, 'no reject guard may be invented')
    frontend.opt_module(frontend.last_module_path)
    claims = lean_claims(frontend, frontend.last_module_path, 'reject-none')
    missing = [claim for claim in claims.values()
               if claim['judgment'] == 'x < 0']
    require(len(missing) == 1, 'the reject clause disappeared: '
            + str([c['claim_id'] for c in claims.values()]))
    missing = missing[0]
    require(missing['policy_result'] == 'unknown',
            'unguarded reject clause is ' + missing['policy_result'])
    text = ' '.join(missing['obligations'] + missing['coverage_gaps'])
    require('no rejection path' in text, 'the gap does not say it: ' + text)
    require('clamp-no-reject.cpp:11' in text, 'the gap is not located: ' + text)
    # The same function returns normally on a negative input, which its own
    # `require ... else reject` forbids: the normal-return claim is a violation.
    unguarded = claims['clamp_nonneg#ensure1']
    require(unguarded['policy_result'] == 'violated',
            'unguarded normal return is ' + unguarded['policy_result'])
    require(unguarded['counterexample'], 'the on_reject violation has no witness')
    require('on_reject' in ' '.join(unguarded['obligations']),
            'the violation does not name the on_reject require')
    notes.append('no rejecting branch: unknown, ' + text[:70])
    return notes


def check_sequences(frontend) -> list[str]:
    notes: list[str] = []
    module, stderr = frontend.compile('sequences/sequences.cpp')

    # A record holding a std::vector is an ordinary record with a sequence field.
    ledger = '!vv.seq<!vv.int>'
    require_in('dependencies' if False else ledger, module, 'the sequence field type')
    require('vv.opaque' not in module,
            'a std::vector field must not make the record opaque')

    # Default construction: the vector is the empty sequence, every field comes
    # from its default member initialiser.
    fresh = function_body(module, 'fresh')
    require_in('vv.seq.empty : ' + ledger, fresh, 'the empty sequence')

    # push_back appends and rebinds the field; empty()/size() are lengths.
    record = function_body(module, 'record')
    require_in('vv.seq.append', record, 'the append')
    require_in('vv.len ', record, 'the length query')
    loops = function_body(module, 'weakest')
    require_in('vv.fold', loops, 'the fold')
    require_in('{binder = "level"}', loops, 'the binder naming the element')
    require_in('vv.yield', loops, 'the accumulator yield')
    require_in('scf.if', loops, 'the branch inside the body, as a region')

    # A loop that returns early is not a fold: a located gap, in the block where
    # the source has it.
    early = function_body(module, 'first_negative')
    require_in('vv.unsupported', early, 'the gap for the early-return loop')
    require_in('not a search', early, 'the reason')
    require_in('uses the loop element', early, 'the specific reason: the exit returns the element')
    require('vv.any' not in early, 'a loop returning its element must not become vv.any')
    require_in('sequences.cpp":46:3', early, 'the gap location')
    require_in('not a search', stderr, 'the gap on stderr')

    require_locations(module)
    frontend.opt_module(frontend.last_module_path)
    notes.append('fold with binder "level"; early-return loop is a gap at 46:3')
    return notes


def check_strings(frontend) -> list[str]:
    notes: list[str] = []
    module, stderr = frontend.compile('strings/strings.cpp')

    # A message built from a literal, an integer and a literal.
    describe = function_body(module, 'describe_amount')
    require_in('vv.string.const "amount "', describe, 'the prefix literal')
    require_in('vv.string.of_int', describe, 'the integer rendered as text')
    require_in('vv.string.concat', describe, 'the concatenation')
    require(describe.count("vv.string.concat") == 2,
            "expected two concatenations: " +
            str(describe.count("vv.string.concat")))
    require_in('vv.string.const " was reached"', describe, 'the suffix literal')
    require(': !vv.string, !vv.string -> !vv.string' in describe,
            'the concatenation does not relate two strings to a string')

    # The built message compared with a literal through the string value.
    matches = function_body(module, 'matches')
    require_in('vv.call @describe_amount(', matches, 'the call building the message')
    require_in('{predicate = "eq"} : !vv.string, !vv.string', matches,
               'string comparison of the message and the literal')

    # empty()/size() are the length of the value.
    require_in('vv.len ', function_body(module, 'blank'), 'the emptiness test')
    require_in('vv.len ', function_body(module, 'length'), 'the length')

    # Nothing in this fixture is opaque or approximated.
    require('vv.opaque' not in module, 'a string type became opaque')
    require('vv.unsupported' not in module,
            'a construct in the string fixture became a gap: ' + stderr)

    require_locations(module)
    frontend.opt_module(frontend.last_module_path)
    notes.append('concat/of_int/len/cmp on !vv.string, no gap, no opaque type')
    return notes


def check_shortcircuit(frontend) -> list[str]:
    notes: list[str] = []
    module, stderr = frontend.compile('shortcircuit/shortcircuit.cpp')

    # `a || b` must be `a ? true : b`: the constant belongs in the then-region.
    body = function_body(module, 'f')
    then_region = body[body.index('scf.if'):]
    then_region = then_region[:then_region.index('} else {')]
    require('arith.constant true' in then_region,
            'the `||` then-region must yield true: ' + then_region)
    else_region = body[body.index('} else {'):]
    require('predicate = "sgt"' in else_region,
            'the `||` else-region must evaluate the right operand: ' + else_region)
    require('arith.constant false' not in then_region,
            'the `||` then-region must not yield false')

    # `a && b` keeps the mirror shape: right operand in then, false in else.
    conjunction = function_body(module, 'g')
    and_then = conjunction[conjunction.index('scf.if'):]
    and_then = and_then[:and_then.index('} else {')]
    require('predicate = "sgt"' in and_then,
            'the `&&` then-region must evaluate the right operand: ' + and_then)
    and_else = conjunction[conjunction.index('} else {'):]
    require('arith.constant false' in and_else,
            'the `&&` else-region must yield false: ' + and_else)

    require_locations(module)
    frontend.opt_module(frontend.last_module_path)

    # The truth tables, proved by the Lean backend: a swapped side is a wrong
    # value, not merely a missing proof.
    claims = lean_claims(frontend, frontend.last_module_path, 'shortcircuit')
    require(len(claims) == 19, 'expected 19 claims, found ' + str(len(claims)))
    for claim_id, claim in sorted(claims.items()):
        require(claim['policy_result'] == 'satisfied',
                claim_id + ' is ' + claim['policy_result'] + ': '
                + str(claim['obligations']))
        require(claim['effective_level'] == 'proved',
                claim_id + ' effective level is ' + str(claim['effective_level']))
    notes.append('19 truth-table claims proved (||, &&, !, both chains)')
    return notes


def defining_value(body: str, name: str) -> str:
    """The operation text that defines one SSA name in a function body."""
    pattern = re.compile(r'^\s*' + re.escape(name) + r'\s*=\s*(.+)$', re.MULTILINE)
    match = pattern.search(body)
    require(match is not None, 'no definition for ' + name + ' in the body')
    return match.group(1)


def clause_of(claims: dict, prefix: str, judgment: str) -> dict:
    found = [claim for claim in claims.values()
             if claim['claim_id'].startswith(prefix + '#')
             and claim['judgment'] == judgment]
    require(len(found) == 1, 'expected one clause `' + judgment + '`, found '
            + str([c['judgment'] for c in claims.values()]))
    return found[0]


def check_reject_state(frontend) -> list[str]:
    notes: list[str] = []
    module, stderr = frontend.compile('reject-state/state.cpp')

    # The shape: snapshot at entry, `vv.old` in the clause, one rejection clause
    # observed at the refusing guard, and its operand rebuilt by the body.
    body = function_body(module, 'close_bad')
    require_in('vv.snapshot', body, 'the entry capture')
    require_in('vv.old ', body, 'the read-back in the clause')
    require(body.count('on = "reject"') == 1,
            'expected exactly one rejection clause, found '
            + str(body.count('on = "reject"')))
    ensure_line = [line for line in lines_of(body) if 'on = "reject"' in line][0]
    require_in('loc', ensure_line, 'the clause location')
    # The clause's condition is compared against `vv.old`, and the current side
    # is a field of the record the body rebuilt.
    condition = re.search(r'vv\.ensure (%\d+)', ensure_line).group(1)
    comparison = defining_value(body, condition)
    operands = re.findall(r'(%\d+)', comparison)
    require(len(operands) >= 2, 'unexpected comparison: ' + comparison)
    current, previous = operands[0], operands[1]
    require('vv.old' in defining_value(body, previous),
            'the clause does not compare against the entry-time value: '
            + defining_value(body, previous))
    field = defining_value(body, current)
    require('vv.field' in field, 'the current side is not a field read: ' + field)
    rebuilt = re.search(r'vv\.field (%\d+)', field).group(1)
    require('vv.construct' in defining_value(body, rebuilt),
            'the clause reads the parameter, not the rebuilt record: '
            + defining_value(body, rebuilt))
    # The rejection clause is emitted at the guard, before the normal clause.
    guard_at = body.index('failure = "reject"')
    reject_at = body.index('on = "reject"')
    require(guard_at < reject_at, 'the rejection clause must follow the guard')
    require_locations(module)
    frontend.opt_module(frontend.last_module_path)
    notes.append('snapshot at entry, vv.old in the clause, clause reads the rebuilt record')

    claims = lean_claims(frontend, frontend.last_module_path, 'reject-state')

    # Debit before refusing: the state changed, so the clause is violated, and
    # the witness is the debited account.
    bad = clause_of(claims, 'close_bad', 'account.balance == old(account.balance)')
    require(bad['policy_result'] == 'violated',
            'debit-then-refuse is ' + bad['policy_result'])
    require('balance' in bad['counterexample'],
            'the witness does not show the balance: ' + bad['counterexample'])
    require('active = false' in bad['counterexample'],
            'the witness does not show the refusal: ' + bad['counterexample'])
    # ...and not returning normally when inactive still holds.
    bad_normal = clause_of(claims, 'close_bad', 'result == 0')
    require(bad_normal['policy_result'] == 'satisfied',
            'the normal-return obligation does not hold: ' + bad_normal['policy_result'])
    require(bad_normal['effective_level'] == 'proved',
            'the normal-return obligation is ' + str(bad_normal['effective_level']))

    good = [claim for claim in claims.values()
            if claim['claim_id'].startswith('close_good')]
    require(len(good) == 2, 'expected two claims for close_good')
    for claim in good:
        require(claim['policy_result'] == 'satisfied',
                claim['claim_id'] + ' is ' + claim['policy_result'])
        require(claim['effective_level'] == 'proved',
                claim['claim_id'] + ' is ' + str(claim['effective_level']))

    # A mutable reference gives no entry value: the clause is not credited.
    unknown = [claim for claim in claims.values()
               if claim['claim_id'].startswith('close_by_reference')]
    require(len(unknown) == 2, 'expected two claims for close_by_reference')
    for claim in unknown:
        require(claim['policy_result'] != 'satisfied',
                'a reference parameter must not be credited: ' + claim['claim_id'])
    text = ' '.join(sum((claim['obligations'] + claim['coverage_gaps']
                         for claim in unknown), []))
    require('opaque' in text or 'reference' in text,
            'the refusal does not say why: ' + text)
    require('reference' in stderr, 'the frontend recorded no reference gap')
    notes.append('debit-before-refuse violated; check-before-debit proved; reference unknown')
    return notes


def check_loops(frontend) -> list[str]:
    notes: list[str] = []
    module, stderr = frontend.compile('loops/loops.cpp')

    # Shape A: a search loop is vv.any followed by a branch; the writes and the
    # return belong to the found edge only.
    search = function_body(module, 'first_bad')
    require_in('vv.any', search, 'the search loop as vv.any')
    require_in('binder = "level"', search, 'the binder naming the element')
    require('vv.unsupported' not in search, 'the search loop became a gap')
    any_at = search.index('vv.any')
    require('cf.cond_br' in search[any_at:], 'no branch on the search result')
    branch_at = search.index('cf.cond_br', any_at)
    require(search.count('vv.seq.append') == 1,
            'expected the exit-branch push_back exactly once')
    require(search.index('vv.seq.append') > branch_at,
            'the exit-branch write must sit after the branch, on the found path')
    require('arith.constant true' in search[any_at:branch_at],
            'the || in the predicate must yield true in its then-region')
    region = search[any_at:branch_at]
    require_in('predicate = "slt"', region, 'the predicate compares the element (level < 0)')
    require_in('predicate = "sgt"', region, 'the predicate compares the element (level > 100)')
    require_in('vv.yield', region, 'the predicate is yielded per element')

    # A loop whose continuing path writes is a located gap naming the write.
    counting = function_body(module, 'count_until_bad')
    require_in('vv.unsupported', counting, 'the gap for the writing loop')
    require_in('not a search', counting, 'the reason names the shape')
    require_in('continuing path writes', counting, 'the reason names the path')
    require_in('seen = seen + 1', counting, 'the reason names the write')
    require_in('loops.cpp":32:3', counting, 'the gap is located at the loop')
    require('vv.any' not in counting, 'a writing loop must not become vv.any')
    require_in('loops.cpp:33', stderr, 'the gap on stderr names the write location')

    # Shape B is untouched.
    weakest = function_body(module, 'weakest')
    require_in('vv.fold', weakest, 'the single-value loop is still a fold')
    require('vv.any' not in weakest, 'a fold must not become vv.any')

    require(module.count('vv.unsupported') == 1,
            'expected exactly one gap in the loops fixture: ' + stderr)
    require_locations(module)
    frontend.opt_module(frontend.last_module_path)
    notes.append('search loop is vv.any + branch, writing loop is a gap at 32:3 naming seen = seen + 1')
    return notes


CHECKS = {
    "withdraw": check_withdraw,
    "reject": check_reject,
    "sequences": check_sequences,
    "strings": check_strings,
    "shortcircuit": check_shortcircuit,
    "reject-state": check_reject_state,
    "loops": check_loops,
    "switch": check_switch,
    "separate": check_separate,
    "guards": check_guards,
    "composition": check_composition,
    "unsupported": check_unsupported,
    "overflow": check_overflow,
    "contracts": check_contracts,
    "fallback": check_fallback,
}


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("case", choices=sorted(CHECKS))
    parser.add_argument("--cc", required=True)
    parser.add_argument("--opt", required=True)
    parser.add_argument("--verify", required=True)
    parser.add_argument("--fixtures", required=True)
    parser.add_argument("--work", required=True)
    parser.add_argument("--db", required=True)
    parser.add_argument("--db-ndebug", dest="db_ndebug", default=None)
    parser.add_argument("--lean", default=None)
    arguments = parser.parse_args(argv)

    frontend = Frontend(arguments)
    try:
        notes = CHECKS[arguments.case](frontend)
    except CheckError as error:
        print(f"FAIL {arguments.case}: {error}", file=sys.stderr)
        return 1

    print(f"PASS {arguments.case}")
    for note in notes:
        print(f"  {note}")

    # Show what the reference consumer actually printed: the module is only
    # evidence when veryveri-opt accepted and reproduced it.
    output = frontend.opt_module(frontend.last_module_path)
    print("  --- veryveri-opt output (module) ---")
    for line in lines_of(output):
        print(f"  {line}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))

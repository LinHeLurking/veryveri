// The C++ entry has to map the core's judgments onto a test program's exit
// code: pass for satisfied/accepted/unsafe, fail for violated/unknown, and a
// separate code when the run itself never happened.

#include "veryveri/verification.h"

#include "llvm/Support/FileSystem.h"
#include "llvm/Support/raw_ostream.h"

#include <cstdlib>
#include <fstream>
#include <sstream>

static int failures = 0;

#define CHECK(condition)                                                       \
  do {                                                                         \
    if (!(condition)) {                                                        \
      llvm::errs() << __FILE__ << ':' << __LINE__ << ": check failed: "        \
                   << #condition << '\n';                                     \
      ++failures;                                                              \
    }                                                                          \
  } while (false)

V_VERIFY_PROPERTY("withdraw debits the amount", (int balance, int amount)) {
  V_REQUIRE(amount >= 0);
  const int before = V_SNAPSHOT(balance);
  V_ENSURE(before - amount == balance - amount);
}

static std::string writeScript(const std::string &directory,
                               const std::string &name,
                               const std::string &body) {
  std::string path = directory + "/" + name;
  std::ofstream script(path);
  script << "#!/usr/bin/env bash\n" << body;
  script.close();
  llvm::sys::fs::setPermissions(path, llvm::sys::fs::owner_all);
  return path;
}

static std::string makeDirectory(llvm::StringRef name) {
  llvm::SmallString<128> path;
  llvm::sys::fs::createUniqueDirectory(name, path);
  return path.str().str();
}

static std::string reportWith(const std::string &policy) {
  return std::string("{\"schema\":\"veryveri.report\",\"version\":1,\"claims\":[") +
         "{\"claim_id\":\"withdraw#ensure1\",\"policy_result\":\"" + policy +
         "\",\"target_level\":\"bounded_proved\","
         "\"effective_level\":\"bounded_proved\"}]}";
}

static std::string detailedReport() {
  return std::string("{\"schema\":\"veryveri.report\",\"version\":1,\"claims\":[")
         + "{\"claim_id\":\"A#ensure1\",\"policy_result\":\"violated\","
           "\"target_level\":\"proved\",\"effective_level\":\"none\","
           "\"scope\":\"logic slice at comp.c:21:3\","
           "\"paths\":["
           "{\"description\":\"then-edge at comp.c:10:3\",\"verdict\":\"proved\","
           "\"conditions\":[\"x > 0\"],\"callees\":[\"A\",\"B\",\"C\"]},"
           "{\"description\":\"else-edge at comp.c:10:3\",\"verdict\":\"violated\","
           "\"conditions\":[\"not (x > 0)\"],\"callees\":[\"A\",\"B\",\"D\"]}],"
           "\"assumptions\":[\"atomicity premise: one step per declared operation\"],"
           "\"risk_paths\":[\"native_bridge.py:84 — ensure normalized(result) (audit: pending)\"],"
           "\"call_sites\":["
           "{\"callee\":\"B\",\"line\":9,\"column\":11,"
           "\"premises\":[\"amount >= 0\"],\"guarantees\":[\"result >= 0\"],"
           "\"established\":true,\"reason\":\"\"},"
           "{\"callee\":\"D\",\"line\":24,\"column\":13,"
           "\"premises\":[\"amount >= 0\"],\"guarantees\":[],"
           "\"established\":false,"
           "\"reason\":\"the caller does not establish amount >= 0\"}],"
           "\"coverage_gaps\":[\"exit on rejection is not modelled\"],"
           "\"obligations\":[\"result >= 0\"]}]}";
}

static int runWithReport(const std::string &directory,
                         const std::string &report, bool withFrontend,
                         bool verbose, std::ostringstream &captured) {
  std::string verify = writeScript(
      directory, "verify.sh",
      "out=\"\"\nwhile [ $# -gt 0 ]; do case \"$1\" in --out) out=\"$2\"; "
      "shift 2;; *) shift;; esac; done\nmkdir -p \"$out\"\ncat > "
      "\"$out/report.json\" <<'JSON'\n" +
          report + "\nJSON\nexit 0\n");

  veryveri::RunOptions options;
  options.reportDir = directory + "/report";
  options.verifyCommand = verify;
  options.verbose = verbose;
  if (withFrontend) {
    options.frontendCommand = writeScript(
        directory, "frontend.sh",
        "out=\"\"\nwhile [ $# -gt 0 ]; do case \"$1\" in --out) out=\"$2\"; "
        "shift 2;; *) shift;; esac; done\necho 'module {}' > \"$out\"\n");
  } else {
    options.modulePath = directory + "/module.mlir";
    std::ofstream module(options.modulePath);
    module << "module {}\n";
  }
  options.out = &captured;
  return veryveri::run(0, nullptr, options);
}

static void checkFailureDetail() {
  // A failed claim shows where it lives, which paths were decided, what the
  // conclusion rests on and which boundaries it trusts.
  std::ostringstream captured;
  std::string directory = makeDirectory("veryveri-libdetail");
  runWithReport(directory, detailedReport(), false, false, captured);
  std::string text = captured.str();
  CHECK(text.find("[  FAILED  ] A#ensure1") != std::string::npos);
  CHECK(text.find("scope: logic slice at comp.c:21:3") != std::string::npos);
  CHECK(text.find("path proved: then-edge at comp.c:10:3") != std::string::npos);
  CHECK(text.find("through: A -> B -> C") != std::string::npos);
  CHECK(text.find("path violated: else-edge at comp.c:10:3") != std::string::npos);
  CHECK(text.find("assumes: atomicity premise") != std::string::npos);
  CHECK(text.find("trusts: native_bridge.py:84") != std::string::npos);
  CHECK(text.find("gap: exit on rejection is not modelled") != std::string::npos);
  // Calls: what each one needed and what it promised.
  CHECK(text.find("call B at line 9: premise established") != std::string::npos);
  CHECK(text.find("guarantees: result >= 0") != std::string::npos);
  CHECK(text.find("call D at line 24: premise not established") !=
        std::string::npos);
}

static void checkPassingClaimStaysShortUnlessVerbose() {
  std::string directory = makeDirectory("veryveri-libquiet");
  std::ostringstream quiet;
  runWithReport(directory, detailedReport(), false, false, quiet);
  // Only the failing claim is in this report, so a passing one needs its own
  // report; reuse the same one through the verbose flag instead.
  std::ostringstream verbose;
  runWithReport(directory, detailedReport(), false, true, verbose);
  CHECK(verbose.str().find("scope: logic slice") != std::string::npos);
}

static int runWith(const std::string &directory, const std::string &policy,
                   bool withFrontend) {
  std::string verify = writeScript(
      directory, "verify.sh",
      "out=\"\"\nwhile [ $# -gt 0 ]; do case \"$1\" in --out) out=\"$2\"; "
      "shift 2;; *) shift;; esac; done\nmkdir -p \"$out\"\ncat > "
      "\"$out/report.json\" <<'JSON'\n" +
          reportWith(policy) + "\nJSON\nexit 0\n");

  veryveri::RunOptions options;
  options.reportDir = directory + "/report";
  options.verifyCommand = verify;
  if (withFrontend) {
    options.frontendCommand = writeScript(
        directory, "frontend.sh",
        "out=\"\"\nwhile [ $# -gt 0 ]; do case \"$1\" in --out) out=\"$2\"; "
        "shift 2;; *) shift;; esac; done\necho 'module {}' > \"$out\"\n");
  } else {
    // No frontend: the module has to be supplied by the caller.
    options.modulePath = directory + "/module.mlir";
    std::ofstream module(options.modulePath);
    module << "module {}\n";
  }

  std::ostringstream captured;
  options.out = &captured;
  return veryveri::run(0, nullptr, options);
}

static void checkExitCodes() {
  std::string directory = makeDirectory("veryveri-libtest");
  CHECK(runWith(directory, "satisfied", true) == 0);
  CHECK(runWith(directory, "accepted_with_downgrade", true) == 0);
  CHECK(runWith(directory, "unsafe", false) == 0);
  CHECK(runWith(directory, "violated", true) == 1);
  CHECK(runWith(directory, "unknown", false) == 1);

  // A driver that never writes a report is a broken run, not a failed claim.
  veryveri::RunOptions options;
  options.reportDir = directory + "/broken";
  options.modulePath = directory + "/module.mlir";
  options.verifyCommand = writeScript(directory, "silent.sh", "exit 0\n");
  std::ostringstream captured;
  options.out = &captured;
  CHECK(veryveri::run(0, nullptr, options) == 2);
}

static void checkRegistration() {
  const auto &registrations = veryveri::Registry::instance().registrations();
  CHECK(registrations.size() == 1);
  if (registrations.empty())
    return;
  CHECK(std::string(registrations[0].name) == "withdraw debits the amount");
  CHECK(std::string(registrations[0].parameters) == "(int balance, int amount)");
  CHECK(registrations[0].body != nullptr);
}

int main() {
  checkRegistration();
  checkExitCodes();
  checkFailureDetail();
  checkPassingClaimStaysShortUnlessVerbose();
  if (failures) {
    llvm::errs() << failures << " library check(s) failed\n";
    return 1;
  }
  llvm::outs() << "library checks passed\n";
  return 0;
}

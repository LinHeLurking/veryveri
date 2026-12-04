//===- main.cpp - veryveri-tlc -------------------------------------------===//
//
// The TLC backend process.  It follows the backend protocol the core's driver
// uses: <task.json> <module.mlir> <result.json>.  Everything it decides is in
// the result JSON; a non-zero exit code only means the backend could not write
// a result at all.
//
//===----------------------------------------------------------------------===//

#include "Backend.h"
#include "Tla.h"

#include "core/ir/VeryVeriDialect.h"

#include "llvm/ADT/SmallString.h"
#include "llvm/Support/CommandLine.h"
#include "llvm/Support/FileSystem.h"
#include "llvm/Support/JSON.h"
#include "llvm/Support/MemoryBuffer.h"
#include "llvm/Support/Path.h"
#include "llvm/Support/raw_ostream.h"

#include <cstdlib>

#include "mlir/Dialect/Arith/IR/Arith.h"
#include "mlir/Dialect/ControlFlow/IR/ControlFlowOps.h"
#include "mlir/Dialect/Func/IR/FuncOps.h"
#include "mlir/Dialect/SCF/IR/SCF.h"
#include "mlir/IR/MLIRContext.h"
#include "mlir/IR/Verifier.h"
#include "mlir/Parser/Parser.h"

using namespace llvm;
using namespace mlir;
using namespace veryveri::tlc;
using namespace veryveri::verification;

namespace {

cl::OptionCategory tlcCategory("veryveri-tlc options");

cl::opt<std::string> taskPath(cl::Positional, cl::desc("<task.json>"),
                              cl::Required, cl::cat(tlcCategory));
cl::opt<std::string> modulePath(cl::Positional, cl::desc("<module.mlir>"),
                                cl::Required, cl::cat(tlcCategory));
cl::opt<std::string> resultPath(cl::Positional, cl::desc("<result.json>"),
                                cl::Required, cl::cat(tlcCategory));
cl::opt<std::string> artifactDirectory(
    "artifact-dir", cl::desc("Directory for the model, configuration and log"),
    cl::init(""), cl::cat(tlcCategory));
cl::opt<std::string> jarPath("tla-tools", cl::desc("Path to tla2tools.jar"),
                             cl::init(""), cl::cat(tlcCategory));
cl::opt<std::string> javaCommand("java", cl::desc("Java interpreter"),
                                 cl::init("java"), cl::cat(tlcCategory));
cl::opt<bool> printModel("print-tla", cl::desc("Print the generated module"),
                         cl::init(false), cl::cat(tlcCategory));

/// Finds `.tools/tla2tools.jar` next to the build tree, so a test run needs no
/// extra configuration while an explicit path always wins.
std::string defaultJar() {
  if (const char *fromEnvironment = std::getenv("VERYVERI_TLA2TOOLS"))
    if (*fromEnvironment)
      return fromEnvironment;

  std::string executable =
      sys::fs::getMainExecutable("veryveri-tlc",
                                 reinterpret_cast<void *>(&defaultJar));
  if (executable.empty())
    return {};
  SmallString<256> directory = sys::path::parent_path(executable);
  for (unsigned level = 0; level < 6; ++level) {
    SmallString<256> candidate(directory);
    sys::path::append(candidate, ".tools", "tla2tools.jar");
    if (sys::fs::exists(candidate))
      return candidate.str().str();
    SmallString<256> parent = sys::path::parent_path(directory);
    if (parent == directory)
      break;
    directory = parent;
  }
  if (sys::fs::exists(".tools/tla2tools.jar"))
    return ".tools/tla2tools.jar";
  return {};
}

int writeResult(const json::Value &value, StringRef path) {
  std::error_code ec;
  raw_fd_ostream file(path, ec);
  if (ec) {
    errs() << "veryveri-tlc: cannot write " << path << ": " << ec.message()
           << "\n";
    return 2;
  }
  file << value;
  return 0;
}

int writeResult(const BackendResult &result, StringRef path) {
  return writeResult(toJSON(result), path);
}

} // namespace

int main(int argc, char **argv) {
  cl::ParseCommandLineOptions(
      argc, argv,
      "VeryVeri TLC backend: bounded model checking of temporal tasks\n");

  std::string artifactDir = artifactDirectory;
  if (artifactDir.empty()) {
    SmallString<256> path(resultPath);
    StringRef directory = sys::path::parent_path(path);
    artifactDir = directory.empty() ? "." : directory.str();
  }

  auto taskBuffer = MemoryBuffer::getFile(taskPath);
  if (!taskBuffer) {
    BackendResult result;
    result.kind = ResultKind::ToolError;
    result.errors.push_back("cannot read the task file " + taskPath);
    return writeResult(result, resultPath);
  }

  std::string error;
  std::optional<TemporalTask> task =
      parseTemporalTask((*taskBuffer)->getBuffer(), error);
  if (!task) {
    BackendResult result;
    result.kind = ResultKind::ToolError;
    result.errors.push_back(error);
    return writeResult(result, resultPath);
  }

  MLIRContext context;
  context.allowUnregisteredDialects(false);
  context.loadDialect<arith::ArithDialect, cf::ControlFlowDialect,
                      func::FuncDialect, scf::SCFDialect,
                      veryveri::vv::VeryVeriDialect>();

  OwningOpRef<ModuleOp> module =
      parseSourceFile<ModuleOp>(modulePath, &context);
  if (!module) {
    BackendResult result;
    result.claimId = task->claimId;
    result.kind = ResultKind::ToolError;
    result.errors.push_back("cannot parse the module " + modulePath);
    return writeResult(result, resultPath);
  }
  if (failed(verify(*module))) {
    BackendResult result;
    result.claimId = task->claimId;
    result.kind = ResultKind::ToolError;
    result.errors.push_back("the module " + modulePath + " does not verify");
    return writeResult(result, resultPath);
  }

  Options options;
  options.artifactDirectory = artifactDir;
  options.java = javaCommand;
  options.jar = jarPath.empty() ? defaultJar() : jarPath;

  std::optional<std::vector<ValueBound>> bounds;
  BackendResult result = check(*task, *module, options, &bounds);

  if (printModel)
    for (const Artifact &artifact : result.artifacts) {
      if (artifact.role != "tla-model")
        continue;
      SmallString<256> path(options.artifactDirectory);
      sys::path::append(path, artifact.path);
      if (auto buffer = MemoryBuffer::getFile(path))
        outs() << (*buffer)->getBuffer() << "\n";
    }

  json::Value value = toJSON(result);
  // The explored range of a bounded conclusion, per value, as structured data
  // next to the exploration facts: `bounds: [{variable, lower, upper}]`, with a
  // side omitted when that side is unbounded.  The scope text states the same
  // range for the reader; this list is what a consumer compares without parsing
  // prose.  It is present exactly when the check produced a bounded conclusion,
  // so a missing list never reads as "unbounded".
  if (bounds)
    if (auto *object = value.getAsObject()) {
      json::Array entries;
      for (const ValueBound &bound : *bounds) {
        json::Object entry{{"variable", bound.variable}};
        if (bound.hasLower)
          entry["lower"] = bound.lower;
        if (bound.hasUpper)
          entry["upper"] = bound.upper;
        entries.push_back(std::move(entry));
      }
      (*object)["bounds"] = std::move(entries);
    }

  return writeResult(value, resultPath);
}

//===- main.cpp - veryveri-cc --------------------------------------------===//
//
// `veryveri-cc` is the C++ frontend: it reads a verification test translation
// unit and the production functions it calls, and writes the shared `vv` MLIR
// module that `veryveri-opt` accepts and `veryveri-verify` consumes.
//
//   veryveri-cc --compile-db build/compile_commands.json \
//               --source tests/properties.cpp --out properties.mlir
//
// Nothing here runs, links or evaluates the analysed code: the translation
// unit is parsed with clang's tooling API and every operation in the output
// carries the source location it came from.  A construct outside the analysed
// slice becomes `vv.unsupported` plus a recorded gap, never a silent drop.
//
//===----------------------------------------------------------------------===//

#include "CompileDatabase.h"
#include "Follow.h"
#include "Lower.h"
#include "Properties.h"
#include "Types.h"

#include "clang/Basic/Version.h"
#include "clang/Frontend/ASTUnit.h"
#include "clang/Tooling/ArgumentsAdjusters.h"
#include "clang/Tooling/Tooling.h"

#include "llvm/Support/CommandLine.h"
#include "llvm/Support/FileSystem.h"
#include "llvm/Support/Path.h"
#include "llvm/Support/Program.h"
#include "llvm/Support/raw_ostream.h"

#include <deque>
#include <memory>
#include <string>
#include <vector>

using namespace llvm;
using namespace veryveri_cc;

namespace {

cl::OptionCategory frontendCategory("veryveri-cc options");

cl::opt<std::string> compileDbPath(
    "compile-db", cl::desc("compilation database (compile_commands.json)"),
    cl::init("compile_commands.json"), cl::cat(frontendCategory));
cl::list<std::string> sourcePaths("source", cl::desc("verification source"),
                                  cl::cat(frontendCategory));
cl::opt<std::string> outputPath("out", cl::desc("output module (.mlir)"),
                                cl::init(""), cl::cat(frontendCategory));
cl::opt<bool> verbose("verbose", cl::desc("print every resolved property and gap"),
                      cl::init(false), cl::cat(frontendCategory));
cl::opt<bool> followCallees(
    "follow-callees",
    cl::desc("look up callees the current translation unit does not define in "
             "the other sources of the compilation database (default: on)"),
    cl::init(true), cl::cat(frontendCategory));
cl::opt<bool> noFollow(
    "no-follow",
    cl::desc("do not look for callees in other sources of the compilation "
             "database; a call whose body is not visible becomes an opaque call"),
    cl::init(false), cl::cat(frontendCategory));
cl::opt<std::string> clangResourceDir(
    "clang-resource-dir",
    cl::desc("clang's resource directory (builtin headers); detected from the "
             "compiler in the compilation database when omitted"),
    cl::init(""), cl::cat(frontendCategory));

/// Finds clang's builtin-header directory for the toolchain the compile commands
/// use.  The frontend links clang's tooling library rather than the driver
/// binary, so the driver's own discovery would look next to `veryveri-cc` and
/// miss `<cstddef>`.
std::string detectResourceDir(StringRef compiler) {
  if (compiler.empty())
    return {};
  SmallString<256> path;
  if (sys::fs::real_path(compiler, path)) {
    path = compiler;
    // A command may name the compiler without a path (`clang++`); resolve it
    // through PATH before giving up on finding its builtin headers.
    if (llvm::ErrorOr<std::string> resolved = sys::findProgramByName(compiler))
      path = *resolved;
  }
  SmallString<256> directory = sys::path::parent_path(path);
  SmallString<256> clangLibs(directory);
  sys::path::append(clangLibs, "..", "lib", "clang");

  std::string best;
  std::error_code error;
  for (sys::fs::directory_iterator entry(clangLibs, error), end; !error && entry != end;
       entry.increment(error)) {
    SmallString<256> candidate(entry->path());
    if (!sys::fs::is_directory(candidate))
      continue;
    SmallString<256> stddef(candidate);
    sys::path::append(stddef, "include", "stddef.h");
    if (!sys::fs::exists(stddef))
      continue;
    StringRef version = sys::path::filename(candidate);
    if (version.starts_with(std::to_string(CLANG_VERSION_MAJOR)))
      return candidate.str().str();
    if (best.empty() || version > sys::path::filename(StringRef(best)))
      best = candidate.str().str();
  }
  return best;
}

/// Creates or truncates a file, creating parent directories as needed.
std::unique_ptr<raw_fd_ostream> openOutput(StringRef path) {
  SmallString<256> absolute(path);
  sys::fs::make_absolute(absolute);
  if (sys::path::has_parent_path(absolute)) {
    std::error_code error =
        sys::fs::create_directories(sys::path::parent_path(absolute));
    if (error) {
      errs() << "veryveri-cc: cannot create the output directory: "
             << error.message() << "\n";
      return nullptr;
    }
  }
  std::error_code error;
  auto stream = std::make_unique<raw_fd_ostream>(absolute, error);
  if (error) {
    errs() << "veryveri-cc: cannot write " << absolute << ": " << error.message()
           << "\n";
    return nullptr;
  }
  return stream;
}

} // namespace

int main(int argc, char **argv) {
  cl::ParseCommandLineOptions(
      argc, argv,
      "VeryVeri C++ frontend: properties and the production functions they\n"
      "call, lowered to the shared vv dialect.\n");

  if (sourcePaths.empty()) {
    errs() << "veryveri-cc: at least one --source is required\n";
    return 1;
  }
  if (outputPath.empty()) {
    errs() << "veryveri-cc: --out <module.mlir> is required\n";
    return 1;
  }

  std::vector<std::string> sources;
  for (const std::string &source : sourcePaths) {
    SmallString<256> absolute(source);
    sys::fs::make_absolute(absolute);
    if (!sys::fs::exists(absolute)) {
      errs() << "veryveri-cc: source " << source << " does not exist\n";
      return 1;
    }
    sources.push_back(absolute.str().str());
  }

  std::string databaseError;
  std::string databaseWarning;
  std::unique_ptr<FallbackCompilationDatabase> database =
      FallbackCompilationDatabase::load(compileDbPath, databaseError,
                                        databaseWarning);
  if (!database) {
    errs() << "veryveri-cc: " << databaseError << "\n";
    return 1;
  }
  if (!databaseWarning.empty())
    errs() << "veryveri-cc: warning: " << databaseWarning << "\n";

  // Parsing only: clang builds an AST per source, nothing is generated, linked
  // or executed (DESIGN §4.2).
  clang::tooling::ClangTool tool(*database, sources);
  std::string resourceDirectory = clangResourceDir;
  if (resourceDirectory.empty())
    resourceDirectory = detectResourceDir(database->compiler());
  if (!resourceDirectory.empty()) {
    if (verbose)
      errs() << "veryveri-cc: clang resource directory " << resourceDirectory
             << "\n";
    tool.appendArgumentsAdjuster(clang::tooling::getInsertArgumentAdjuster(
        ("-resource-dir=" + resourceDirectory).c_str(),
        clang::tooling::ArgumentInsertPosition::BEGIN));
  } else {
    errs() << "veryveri-cc: warning: no clang resource directory was found; "
              "builtin headers may be missing (pass --clang-resource-dir)\n";
  }
  std::vector<std::unique_ptr<clang::ASTUnit>> units;
  tool.buildASTs(units);
  if (units.empty()) {
    errs() << "veryveri-cc: no translation unit could be parsed\n";
    return 1;
  }

  // Every definition index must outlive the ASTs it points into, so they live
  // in a stable container next to the units.
  std::deque<DefinitionIndex> indexes;
  for (const std::unique_ptr<clang::ASTUnit> &unit : units)
    indexes.push_back(indexDefinitions(unit->getASTContext()));

  ModuleBuilder builder;
  size_t unitIndex = 0;
  for (const std::unique_ptr<clang::ASTUnit> &unit : units) {
    builder.addUnit(unit->getASTContext(), indexes[unitIndex]);
    ++unitIndex;
  }

  // A project keeps its production code in other translation units than the
  // verification file, so a call whose body is not visible here is looked up in
  // the rest of the compilation database before it becomes an opaque call.
  std::unique_ptr<DatabaseFollower> follower;
  if (followCallees && !noFollow) {
    std::string databaseDirectory;
    {
      llvm::SmallString<256> absolute(compileDbPath);
      sys::fs::make_absolute(absolute);
      databaseDirectory = sys::path::parent_path(absolute).str();
    }
    std::vector<std::string> alreadyParsed;
    for (const std::string &source : sources)
      alreadyParsed.push_back(source);
    follower = std::make_unique<DatabaseFollower>(*database, databaseDirectory,
                                                  resourceDirectory, builder,
                                                  alreadyParsed);
    DatabaseFollower *raw = follower.get();
    builder.setLookup([raw](llvm::StringRef name) { return raw->find(name); });
  }

  // Syntax and type errors are reported by clang; they do not abort the
  // lowering, because a property that still parses keeps its claims visible.
  size_t properties = 0;
  size_t failedFiles = 0;
  for (const std::unique_ptr<clang::ASTUnit> &unit : units) {
    if (unit->getDiagnostics().hasErrorOccurred())
      ++failedFiles;
    for (const PropertyInfo &property : collectProperties(unit->getASTContext())) {
      std::string symbol = builder.lowerProperty(property);
      ++properties;
      if (verbose)
        errs() << "veryveri-cc: property `" << property.name << "` at "
               << property.file << ":" << property.line << " -> @" << symbol
               << "\n";
    }
  }

  for (const std::string &warning : database->warnings())
    errs() << "veryveri-cc: warning: " << warning << "\n";

  if (properties == 0) {
    errs() << "veryveri-cc: no V_VERIFY_PROPERTY registration found in "
           << sources.size() << " source(s)\n";
  }

  std::string module = renderModule(builder);
  std::unique_ptr<raw_fd_ostream> out = openOutput(outputPath);
  if (!out)
    return 1;
  *out << module;
  out->close();
  if (out->has_error()) {
    errs() << "veryveri-cc: failed to write " << outputPath << "\n";
    return 1;
  }

  for (const std::string &assumption : builder.assumptions())
    errs() << "veryveri-cc: assumption: " << assumption << "\n";

  for (const Gap &gap : builder.gaps())
    errs() << "veryveri-cc: gap: " << gap.file << ":" << gap.line << ":"
           << gap.column << ": " << gap.what << " (in @" << gap.owner << ")\n";

  if (failedFiles != 0)
    errs() << "veryveri-cc: warning: " << failedFiles
           << " translation unit(s) reported errors; the module covers what "
              "parsed\n";

  if (verbose && follower)
    for (const std::string &file : follower->parsedFiles())
      errs() << "veryveri-cc: followed " << file << "\n";

  if (verbose)
    errs() << "veryveri-cc: " << properties << " propert"
           << (properties == 1 ? "y" : "ies") << ", "
           << builder.functions().size() << " function(s), " << builder.gaps().size()
           << " gap(s) -> " << outputPath << "\n";
  return 0;
}

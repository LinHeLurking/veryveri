#include "Follow.h"

#include "clang/Basic/Diagnostic.h"
#include "clang/Tooling/ArgumentsAdjusters.h"
#include "clang/Tooling/Tooling.h"

#include "llvm/ADT/STLExtras.h"
#include "llvm/Support/FileSystem.h"
#include "llvm/Support/Path.h"
#include "llvm/Support/raw_ostream.h"

using namespace clang;
using namespace veryveri_cc;

namespace {

bool looksLikeSource(llvm::StringRef path) {
  return path.ends_with(".cpp") || path.ends_with(".cc") ||
         path.ends_with(".cxx") || path.ends_with(".c++") ||
         path.ends_with(".C");
}

/// Discards the diagnostics of a speculative parse: a source the analysis
/// opened looking for one definition must not flood the report of a project
/// whose build accepts it.
class QuietDiagnostics : public DiagnosticConsumer {
public:
  void HandleDiagnostic(DiagnosticsEngine::Level level,
                        const Diagnostic &info) override {
    if (level >= DiagnosticsEngine::Error)
      ++errors_;
  }
  unsigned errors() const { return errors_; }

private:
  unsigned errors_ = 0;
};

} // namespace

DatabaseFollower::DatabaseFollower(
    const clang::tooling::CompilationDatabase &database,
    std::string databaseDirectory, std::string resourceDirectory,
    ModuleBuilder &module, const std::vector<std::string> &alreadyParsed)
    : database_(database), directory_(std::move(databaseDirectory)),
      resourceDirectory_(std::move(resourceDirectory)), module_(module),
      parsed_(alreadyParsed) {
  // Deterministic order: the database's own.
  for (const std::string &file : database_.getAllFiles()) {
    if (!looksLikeSource(file))
      continue;
    llvm::SmallString<256> absolute(file);
    if (!llvm::sys::path::is_absolute(file))
      absolute = llvm::SmallString<256>(directory_);
    if (!llvm::sys::path::is_absolute(file))
      llvm::sys::path::append(absolute, file);
    std::string candidate = absolute.str().str();
    if (llvm::is_contained(parsed_, candidate) ||
        llvm::is_contained(candidates_, candidate))
      continue;
    candidates_.push_back(std::move(candidate));
  }
}

std::unique_ptr<ASTUnit> DatabaseFollower::parse(const std::string &file) {
  std::vector<std::string> sources{file};
  clang::tooling::ClangTool tool(database_, sources);
  QuietDiagnostics diagnostics;
  tool.setDiagnosticConsumer(&diagnostics);
  if (!resourceDirectory_.empty())
    tool.appendArgumentsAdjuster(clang::tooling::getInsertArgumentAdjuster(
        ("-resource-dir=" + resourceDirectory_).c_str(),
        clang::tooling::ArgumentInsertPosition::BEGIN));

  std::vector<std::unique_ptr<ASTUnit>> units;
  tool.buildASTs(units);
  if (units.empty() || units.front()->getDiagnostics().hasErrorOccurred())
    return nullptr;
  return std::move(units.front());
}

const FunctionDecl *DatabaseFollower::find(llvm::StringRef qualifiedName) {
  while (next_ < candidates_.size()) {
    std::string file = candidates_[next_++];
    parsed_.push_back(file);
    std::unique_ptr<ASTUnit> unit = parse(file);
    if (!unit)
      continue;
    ASTContext &context = unit->getASTContext();
    indexes_.push_back(indexDefinitions(context));
    // The unit joins the analysed slice before it is searched, so a definition
    // it provides can call into anything already indexed.
    module_.addUnit(context, indexes_.back());
    units_.push_back(std::move(unit));
    auto found = indexes_.back().find(qualifiedName);
    if (found != indexes_.back().end())
      return found->second;
  }
  return nullptr;
}

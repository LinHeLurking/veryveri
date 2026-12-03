//===- CompileDatabase.h - compile arguments per source ------------------===//
//
// The frontend parses a translation unit with the arguments the build actually
// uses (DESIGN §4.2: "前端按该目标的编译参数解析生产符号、字段和算术操作"), so it
// reads a `compile_commands.json`.  A source the database does not list is
// still parsed, with documented defaults and a warning: refusing to analyse a
// file because the build system forgot it would trade a visible gap for an
// invisible one.
//
//===----------------------------------------------------------------------===//

#ifndef VERYVERI_CC_COMPILEDATABASE_H
#define VERYVERI_CC_COMPILEDATABASE_H

#include "clang/Tooling/CompilationDatabase.h"

#include "llvm/ADT/StringRef.h"

#include <memory>
#include <string>
#include <vector>

namespace veryveri_cc {

/// Wraps a compilation database and synthesises a command for any source it
/// does not cover.
class FallbackCompilationDatabase : public clang::tooling::CompilationDatabase {
public:
  FallbackCompilationDatabase(
      std::unique_ptr<clang::tooling::CompilationDatabase> inner,
      std::string databaseDirectory);

  std::vector<clang::tooling::CompileCommand>
  getCompileCommands(llvm::StringRef filePath) const override;
  std::vector<std::string> getAllFiles() const override;
  std::vector<clang::tooling::CompileCommand> getAllCompileCommands() const override;

  /// Warnings produced while resolving commands; each one names the source and
  /// the arguments that were used instead.
  const std::vector<std::string> &warnings() const { return warnings_; }

  /// The compiler the recorded commands use, so the frontend can find that
  /// toolchain's builtin headers.
  llvm::StringRef compiler() const {
    return templateArguments_.empty() ? llvm::StringRef()
                                      : llvm::StringRef(templateArguments_.front());
  }

  /// Loads a compilation database, or returns null with a reason.  A missing
  /// database is not fatal: every source then falls back to the defaults.
  static std::unique_ptr<FallbackCompilationDatabase>
  load(llvm::StringRef path, std::string &error, std::string &warning);

private:
  clang::tooling::CompileCommand fallbackFor(llvm::StringRef filePath) const;

  mutable std::vector<std::string> warnings_;
  std::unique_ptr<clang::tooling::CompilationDatabase> inner_;
  std::string directory_;
  /// Arguments of one recorded command, reused for sources the database omits.
  std::vector<std::string> templateArguments_;
};

} // namespace veryveri_cc

#endif // VERYVERI_CC_COMPILEDATABASE_H

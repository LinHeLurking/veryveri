//===- Follow.h - resolve callees across translation units ----------------===//
//
// A real project keeps the verification file and the production code in
// separate translation units: `ledger.verify.cpp` includes `ledger.h` and calls
// `withdraw`, whose body lives in `ledger.cpp`.  The frontend analyses the
// translation unit it is given, so without this lookup every such call would
// become an opaque call — the everyday layout of a C++ project could not be
// verified at all.
//
// The lookup asks the compilation database: it parses candidate sources with
// their own recorded arguments (never linking or running them), indexes the
// definitions each one provides, and returns the one being looked for.  A
// candidate that fails to parse, or that only declares the symbol, leaves the
// call an explicit gap at the caller's location.
//
//===----------------------------------------------------------------------===//

#ifndef VERYVERI_CC_FOLLOW_H
#define VERYVERI_CC_FOLLOW_H

#include "Lower.h"
#include "Properties.h"

#include "clang/Frontend/ASTUnit.h"
#include "clang/Tooling/CompilationDatabase.h"

#include "llvm/ADT/StringMap.h"
#include "llvm/ADT/StringRef.h"

#include <deque>
#include <memory>
#include <string>
#include <vector>

namespace veryveri_cc {

/// Parses database sources on demand until the requested definition is found.
class DatabaseFollower {
public:
  DatabaseFollower(const clang::tooling::CompilationDatabase &database,
                   std::string databaseDirectory, std::string resourceDirectory,
                   ModuleBuilder &module, const std::vector<std::string> &alreadyParsed);

  /// Definition of `qualifiedName` in some listed source, or null.
  const clang::FunctionDecl *find(llvm::StringRef qualifiedName);

  /// Sources parsed so far, in the order they were opened.
  const std::vector<std::string> &parsedFiles() const { return parsed_; }

private:
  std::unique_ptr<clang::ASTUnit> parse(const std::string &file);

  const clang::tooling::CompilationDatabase &database_;
  std::string directory_;
  std::string resourceDirectory_;
  ModuleBuilder &module_;

  std::vector<std::string> candidates_;
  size_t next_ = 0;
  std::vector<std::string> parsed_;
  /// ASTs and definition indexes must outlive the declarations they hold.
  std::deque<std::unique_ptr<clang::ASTUnit>> units_;
  std::deque<DefinitionIndex> indexes_;
};

} // namespace veryveri_cc

#endif // VERYVERI_CC_FOLLOW_H

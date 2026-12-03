//===- Lower.h - lowering C++ properties and production functions ---------===//
//
// One `func.func` per property body and per production function the properties
// call, in the shared `vv` dialect.  What the lowering guarantees:
//
//  * source order == SSA order, including short-circuit operators, which become
//    `scf.if` regions so the right-hand side is only evaluated on the path that
//    evaluates it in C++;
//  * every operation carries its own source location, so a claim can be
//    attributed to the clause at `file:line:col` and not to a whole function;
//  * integer arithmetic on `!vv.int` carries the domain obligation its C++
//    source type implies (signed overflow), recorded at the operation's
//    location and on the function's declared domain;
//  * anything outside the supported slice becomes `vv.unsupported` plus a
//    recorded gap, never a silent drop (DESIGN §8.2).
//
//===----------------------------------------------------------------------===//

#ifndef VERYVERI_CC_LOWER_H
#define VERYVERI_CC_LOWER_H

#include "Contract.h"
#include "Emitter.h"
#include "Properties.h"
#include "Types.h"

#include "clang/AST/ASTContext.h"
#include "clang/AST/Decl.h"

#include "llvm/ADT/DenseMap.h"
#include "llvm/ADT/StringMap.h"

#include <functional>
#include <memory>
#include <string>
#include <vector>

namespace veryveri_cc {

/// One construct outside the analysed slice.
struct Gap {
  std::string what;
  std::string owner;
  std::string file;
  unsigned line = 0;
  unsigned column = 1;

  std::string sortKey() const;
};

/// Accumulates the lowered module: function texts, gaps and the symbol table
/// shared by every translation unit being analysed.
class ModuleBuilder {
public:
  ModuleBuilder() = default;

  /// Registers one parsed translation unit so a call can reach a definition
  /// that lives in another listed source.  Each unit keeps its own type mapper:
  /// a `clang::QualType` belongs to the AST it came from and cannot be resolved
  /// through another translation unit's context.
  void addUnit(clang::ASTContext &context, const DefinitionIndex &definitions);

  /// The type mapper of one translation unit.
  TypeMapper &typesFor(clang::ASTContext &context);

  /// Definition of `callee` inside the analysed slice, or null when the callee
  /// is a third-party or library function.
  ///
  /// When the definition is not visible in the caller's translation unit the
  /// builder asks `lookup_`, which parses the source the compilation database
  /// names and registers it here, so a project laid out as the usual
  /// "header + separate .cpp" is analysed as one module.
  const clang::FunctionDecl *definitionFor(const clang::FunctionDecl *callee);

  /// Installs the cross-translation-unit definition lookup.
  using DefinitionLookup =
      std::function<const clang::FunctionDecl *(llvm::StringRef qualifiedName)>;
  void setLookup(DefinitionLookup lookup) { lookup_ = std::move(lookup); }
  bool hasLookup() const { return static_cast<bool>(lookup_); }

  /// Lowers a definition once and returns its symbol.
  std::string request(const clang::FunctionDecl *definition);

  /// Symbol a definition is (or will be) lowered to.
  std::string symbolFor(const clang::FunctionDecl *definition);

  /// Lowers one property body and returns its symbol.
  std::string lowerProperty(const PropertyInfo &property);

  void addFunction(std::string text) { functions_.push_back(std::move(text)); }
  void addGap(const Gap &gap);
  /// A trusted declaration the source makes (`llvm_unreachable`), recorded so
  /// the report can show what the analysis took on faith.
  void addAssumption(const std::string &assumption);
  const std::vector<std::string> &assumptions() const { return assumptions_; }
  void addWarning(std::string warning) { warnings_.push_back(std::move(warning)); }

  const std::vector<Gap> &gaps() const { return gaps_; }
  const std::vector<std::string> &warnings() const { return warnings_; }
  const std::vector<std::string> &functions() const { return functions_; }

private:
  std::string uniqueSymbol(llvm::StringRef base);

  std::vector<clang::ASTContext *> unitContexts_;
  std::vector<const DefinitionIndex *> unitIndexes_;
  std::vector<std::unique_ptr<TypeMapper>> unitTypes_;
  llvm::DenseMap<const clang::FunctionDecl *, std::string> symbols_;
  llvm::DenseMap<const clang::FunctionDecl *, bool> lowered_;
  llvm::StringMap<unsigned> symbolCounts_;
  std::vector<std::string> functions_;
  DefinitionLookup lookup_;
  /// Qualified name -> symbol, so a function that is reachable from two
  /// translation units is lowered once.
  llvm::StringMap<std::string> symbolsByName_;
  llvm::StringMap<bool> loweredByName_;
  std::vector<Gap> gaps_;
  std::vector<std::string> assumptions_;
  std::vector<std::string> warnings_;
};

/// Renders the module text around the collected functions.
std::string renderModule(const ModuleBuilder &module);

} // namespace veryveri_cc

#endif // VERYVERI_CC_LOWER_H

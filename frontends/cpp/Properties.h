//===- Properties.h - finding verification properties in the AST ----------===//
//
// `V_VERIFY_PROPERTY(name, params)` expands (include/veryveri/verification.h)
// to a static function plus a `veryveri::Registrar` object whose constructor
// arguments are the property name, `__FILE__`, `__LINE__`, the stringified
// parameter list and a pointer to the function body.
//
// The frontend matches those `VarDecl`s, resolves the function, and reads its
// body: the registration is the only link between a name a developer writes and
// a body the analyser lowers.  Nothing is executed; the constructor call is
// never evaluated.
//
//===----------------------------------------------------------------------===//

#ifndef VERYVERI_CC_PROPERTIES_H
#define VERYVERI_CC_PROPERTIES_H

#include "clang/AST/ASTContext.h"
#include "clang/AST/Decl.h"

#include "llvm/ADT/StringMap.h"
#include "llvm/ADT/StringRef.h"

#include <string>
#include <vector>

namespace veryveri_cc {

/// One registered property of a translation unit.
struct PropertyInfo {
  std::string name;
  std::string file;
  unsigned line = 0;
  unsigned column = 1;
  std::string parameters;
  const clang::FunctionDecl *function = nullptr;
  /// AST the function belongs to; declarations never outlive their ASTUnit.
  clang::ASTContext *context = nullptr;
};

/// Index of every function definition visible in one translation unit, keyed by
/// qualified name.  It is what lets `vv.call` reach a production function whose
/// body lives in another listed source.
using DefinitionIndex = llvm::StringMap<const clang::FunctionDecl *>;

/// Collects the registered properties of a translation unit, in source order.
std::vector<PropertyInfo> collectProperties(clang::ASTContext &context);

/// Builds the definition index of a translation unit.
DefinitionIndex indexDefinitions(clang::ASTContext &context);

/// True when a symbol may be inlined into the analysed slice: the core lowers
/// functions, not declarations, and a function from a system header is a third
/// party boundary, not production source (DESIGN §7.7).
bool isAnalysable(const clang::FunctionDecl *function);

/// Turns a source name into a valid `func.func` symbol: ASCII letters, digits
/// and `_`, never starting with a digit.
std::string sanitizeSymbol(llvm::StringRef name);

} // namespace veryveri_cc

#endif // VERYVERI_CC_PROPERTIES_H

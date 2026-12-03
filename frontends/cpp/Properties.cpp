#include "Properties.h"

#include "clang/AST/RecursiveASTVisitor.h"
#include "clang/AST/StmtVisitor.h"
#include "clang/Basic/SourceManager.h"

#include "llvm/ADT/DenseSet.h"

using namespace clang;
using namespace veryveri_cc;

namespace {

/// Finds the `veryveri::Registrar` constructor call inside a registration's
/// initializer.  The initializer is usually the constructor expression itself,
/// but a copy-initialisation or a temporary would wrap it, so the search walks
/// the whole expression.
class RegistrarCallFinder : public RecursiveASTVisitor<RegistrarCallFinder> {
public:
  explicit RegistrarCallFinder(const Expr *root) {
    if (root)
      TraverseStmt(const_cast<Expr *>(root));
  }

  const CXXConstructExpr *call = nullptr;
  bool found() const { return call != nullptr; }

  bool VisitCXXConstructExpr(CXXConstructExpr *expression) {
    if (call || expression->getNumArgs() != 5)
      return true;
    const CXXConstructorDecl *constructor = expression->getConstructor();
    if (!constructor || constructor->getNameAsString() != "Registrar")
      return true;
    call = expression;
    return true;
  }

  bool VisitCXXTemporaryObjectExpr(CXXTemporaryObjectExpr *expression) {
    return VisitCXXConstructExpr(expression);
  }
};

/// Finds the first function a registration refers to.
class FunctionFinder : public RecursiveASTVisitor<FunctionFinder> {
public:
  const FunctionDecl *function = nullptr;

  bool VisitDeclRefExpr(DeclRefExpr *expression) {
    if (function)
      return true;
    if (const auto *declaration = dyn_cast<FunctionDecl>(expression->getDecl()))
      function = declaration;
    return true;
  }
};

/// The expression a registration argument really is: a string literal decays to
/// `const char *`, so the literal sits under an implicit cast.
const Expr *peelCasts(const Expr *expression) {
  while (expression) {
    if (const auto *cast = dyn_cast<ImplicitCastExpr>(expression)) {
      expression = cast->getSubExpr();
      continue;
    }
    if (const auto *parens = dyn_cast<ParenExpr>(expression)) {
      expression = parens->getSubExpr();
      continue;
    }
    if (const auto *constant = dyn_cast<ConstantExpr>(expression)) {
      expression = constant->getSubExpr();
      continue;
    }
    break;
  }
  return expression;
}

std::string stringOf(const Expr *expression, ASTContext &context) {
  (void)context;
  if (const auto *literal = dyn_cast_or_null<StringLiteral>(peelCasts(expression)))
    return literal->getString().str();
  return {};
}

unsigned lineOf(const Expr *expression) {
  if (const auto *literal = dyn_cast_or_null<IntegerLiteral>(peelCasts(expression)))
    return static_cast<unsigned>(literal->getValue().getZExtValue());
  return 0;
}

} // namespace

std::vector<PropertyInfo> veryveri_cc::collectProperties(ASTContext &context) {
  SourceManager &sources = context.getSourceManager();
  std::vector<PropertyInfo> properties;

  for (Decl *declaration : context.getTranslationUnitDecl()->decls()) {
    std::vector<Decl *> pending{declaration};
    while (!pending.empty()) {
      Decl *current = pending.back();
      pending.pop_back();

      if (auto *record = dyn_cast<RecordDecl>(current)) {
        // Nested classes can hold registrations too; keep the walk cheap but
        // complete for the scopes a test file actually uses.
        for (Decl *nested : record->decls())
          pending.push_back(nested);
        continue;
      }
      if (auto *namespaceDecl = dyn_cast<NamespaceDecl>(current)) {
        for (Decl *nested : namespaceDecl->decls())
          pending.push_back(nested);
        continue;
      }

      auto *variable = dyn_cast<VarDecl>(current);
      if (!variable)
        continue;
      const QualType type = variable->getType();
      if (!llvm::StringRef(type.getAsString()).contains("Registrar"))
        continue;

      RegistrarCallFinder finder(variable->getInit());
      if (!finder.found()) {
        // A registration whose initializer the frontend cannot read (for
        // example after a macro-expanded wrapper) is still a property: the
        // macro names its function after the registration's line.
        continue;
      }

      PropertyInfo property;
      property.parameters = stringOf(finder.call->getArg(3), context);
      property.name = stringOf(finder.call->getArg(0), context);
      property.file = stringOf(finder.call->getArg(1), context);
      property.line = lineOf(finder.call->getArg(2));

      FunctionFinder functions;
      functions.TraverseStmt(const_cast<Expr *>(finder.call->getArg(4)));
      if (!functions.function)
        continue;
      property.function = functions.function->getDefinition();
      property.context = &context;
      if (!property.function)
        continue;

      PresumedLoc presumed =
          sources.getPresumedLoc(variable->getLocation(), /*UseLineDirectives=*/true);
      if (property.file.empty() && !presumed.isInvalid())
        property.file = presumed.getFilename();
      if (property.line == 0 && !presumed.isInvalid())
        property.line = presumed.getLine();
      if (!presumed.isInvalid())
        property.column = presumed.getColumn();
      if (property.name.empty())
        property.name = property.function->getNameAsString();
      properties.push_back(std::move(property));
    }
  }

  llvm::stable_sort(properties, [](const PropertyInfo &left,
                                   const PropertyInfo &right) {
    if (left.file != right.file)
      return left.file < right.file;
    return left.line < right.line;
  });
  return properties;
}

DefinitionIndex veryveri_cc::indexDefinitions(ASTContext &context) {
  DefinitionIndex index;
  struct Collector : RecursiveASTVisitor<Collector> {
    DefinitionIndex &index;
    explicit Collector(DefinitionIndex &index) : index(index) {}
    bool VisitFunctionDecl(FunctionDecl *function) {
      if (!function->doesThisDeclarationHaveABody())
        return true;
      std::string qualified = function->getQualifiedNameAsString();
      // Keep the first definition: later redeclarations have no body of their
      // own, and a template specialisation reuses the same qualified name.
      if (!index.count(qualified))
        index[qualified] = function;
      return true;
    }
  } collector(index);
  collector.TraverseDecl(context.getTranslationUnitDecl());
  return index;
}

bool veryveri_cc::isAnalysable(const FunctionDecl *function) {
  if (!function)
    return false;
  if (!function->doesThisDeclarationHaveABody())
    return false;
  if (function->isVariadic())
    return false;
  if (function->isDeleted() || function->isDefaulted())
    return false;
  if (const CXXMethodDecl *method = dyn_cast<CXXMethodDecl>(function))
    if (method->isVirtual())
      return false;
  SourceLocation location = function->getLocation();
  if (location.isInvalid())
    return true;
  SourceManager &sources = function->getASTContext().getSourceManager();
  if (sources.isInSystemHeader(location))
    return false;
  PresumedLoc presumed = sources.getPresumedLoc(location);
  if (!presumed.isInvalid()) {
    llvm::StringRef file = presumed.getFilename();
    // Headers from the toolchain are third-party boundaries even when clang
    // does not classify them as system headers (custom include paths).
    if (file.contains("/lib/clang/") || file.contains("/include/c++/") ||
        file.contains("/c++/v1/"))
      return false;
  }
  return true;
}

std::string veryveri_cc::sanitizeSymbol(llvm::StringRef name) {
  std::string symbol;
  for (char character : name) {
    bool ok = (character >= 'a' && character <= 'z') ||
              (character >= 'A' && character <= 'Z') ||
              (character >= '0' && character <= '9') || character == '_';
    if (ok)
      symbol.push_back(character);
    else if (!symbol.empty() && symbol.back() != '_')
      symbol.push_back('_');
  }
  while (!symbol.empty() && symbol.back() == '_')
    symbol.pop_back();
  if (symbol.empty())
    symbol = "unnamed";
  if (symbol.front() >= '0' && symbol.front() <= '9')
    symbol = "f_" + symbol;
  return symbol;
}

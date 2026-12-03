#include "Contract.h"

#include "clang/AST/ASTContext.h"
#include "clang/AST/RawCommentList.h"
#include "clang/Basic/SourceManager.h"

#include "llvm/ADT/StringExtras.h"
#include "llvm/ADT/StringRef.h"

#include <cctype>

using namespace clang;
using namespace veryveri_cc;

namespace {

//===----------------------------------------------------------------------===//
// Tokenizer
//===----------------------------------------------------------------------===//

struct Token {
  enum class Kind { End, Integer, String, Identifier, Operator, Invalid };
  Kind kind = Kind::End;
  std::string text;
  long long integer = 0;
  unsigned column = 0;
};

class Lexer {
public:
  Lexer(llvm::StringRef text, unsigned firstColumn)
      : text_(text), index_(0), column_(firstColumn) {}

  Token next() {
    while (index_ < text_.size() && std::isspace(
               static_cast<unsigned char>(text_[index_])))
      advance();
    Token token;
    if (index_ >= text_.size()) {
      token.kind = Token::Kind::End;
      token.column = column_;
      return token;
    }
    char character = text_[index_];
    token.column = column_;

    if (std::isdigit(static_cast<unsigned char>(character))) {
      // Signs are operators, never part of a literal: `a - 1` and `a -1` must
      // parse the same way.
      unsigned start = index_;
      while (index_ < text_.size() &&
             std::isdigit(static_cast<unsigned char>(text_[index_])))
        advance();
      token.kind = Token::Kind::Integer;
      token.text = text_.substr(start, index_ - start).str();
      token.integer = std::strtoll(token.text.c_str(), nullptr, 10);
      return token;
    }
    if (std::isalpha(static_cast<unsigned char>(character)) || character == '_') {
      unsigned start = index_;
      while (index_ < text_.size() &&
             (std::isalnum(static_cast<unsigned char>(text_[index_])) ||
              text_[index_] == '_'))
        advance();
      token.kind = Token::Kind::Identifier;
      token.text = text_.substr(start, index_ - start).str();
      return token;
    }
    if (character == '"') {
      advance();
      std::string value;
      bool closed = false;
      while (index_ < text_.size()) {
        char current = text_[index_];
        advance();
        if (current == '"') {
          closed = true;
          break;
        }
        if (current == '\\' && index_ < text_.size()) {
          value.push_back(text_[index_]);
          advance();
          continue;
        }
        value.push_back(current);
      }
      if (!closed) {
        token.kind = Token::Kind::Invalid;
        return token;
      }
      token.kind = Token::Kind::String;
      token.text = std::move(value);
      return token;
    }
    static const char *operators[] = {"==", "!=", "<=", ">=", "&&", "||",
                                      "<",  ">",  "+",  "-",  "*",  "/",
                                      "%",  "!",  "(",  ")",  ".",  ","};
    for (const char *op : operators) {
      llvm::StringRef candidate(op);
      if (text_.substr(index_).starts_with(candidate)) {
        token.kind = Token::Kind::Operator;
        token.text = candidate.str();
        for (size_t step = 0; step < candidate.size(); ++step)
          advance();
        return token;
      }
    }
    token.kind = Token::Kind::Invalid;
    token.text = std::string(1, character);
    advance();
    return token;
  }

private:
  void advance() {
    ++index_;
    ++column_;
  }

  llvm::StringRef text_;
  size_t index_;
  unsigned column_;
};

//===----------------------------------------------------------------------===//
// Expression parser
//===----------------------------------------------------------------------===//

class Parser {
public:
  Parser(llvm::StringRef text, unsigned line, unsigned firstColumn)
      : lexer_(text, firstColumn), line_(line) {
    advance();
  }

  std::optional<ConditionExpr> parse() {
    auto expression = parseOr();
    if (!expression)
      return std::nullopt;
    if (current_.kind != Token::Kind::End) {
      error_ = "unexpected token `" + current_.text + "`";
      return std::nullopt;
    }
    return expression;
  }

  std::string error() const { return error_; }

private:
  void advance() { current_ = lexer_.next(); }

  bool is(llvm::StringRef text) const {
    return (current_.kind == Token::Kind::Operator ||
            current_.kind == Token::Kind::Identifier) &&
           current_.text == text;
  }

  ConditionExpr make(ConditionExpr::Kind kind) const {
    ConditionExpr node;
    node.kind = kind;
    node.line = line_;
    node.column = current_.column;
    return node;
  }

  std::optional<ConditionExpr> parseOr() {
    auto left = parseAnd();
    if (!left)
      return std::nullopt;
    while (is("||")) {
      unsigned column = current_.column;
      advance();
      auto right = parseAnd();
      if (!right)
        return std::nullopt;
      ConditionExpr node;
      node.kind = ConditionExpr::Kind::Binary;
      node.text = "||";
      node.line = line_;
      node.column = column;
      node.children.push_back(std::move(*left));
      node.children.push_back(std::move(*right));
      left = std::move(node);
    }
    return left;
  }

  std::optional<ConditionExpr> parseAnd() {
    auto left = parseCompare();
    if (!left)
      return std::nullopt;
    while (is("&&")) {
      unsigned column = current_.column;
      advance();
      auto right = parseCompare();
      if (!right)
        return std::nullopt;
      ConditionExpr node;
      node.kind = ConditionExpr::Kind::Binary;
      node.text = "&&";
      node.line = line_;
      node.column = column;
      node.children.push_back(std::move(*left));
      node.children.push_back(std::move(*right));
      left = std::move(node);
    }
    return left;
  }

  std::optional<ConditionExpr> parseCompare() {
    auto left = parseAdditive();
    if (!left)
      return std::nullopt;
    for (const char *op : {"==", "!=", "<=", ">=", "<", ">"}) {
      if (!is(op))
        continue;
      unsigned column = current_.column;
      advance();
      auto right = parseAdditive();
      if (!right)
        return std::nullopt;
      ConditionExpr node;
      node.kind = ConditionExpr::Kind::Compare;
      node.text = op;
      node.line = line_;
      node.column = column;
      node.children.push_back(std::move(*left));
      node.children.push_back(std::move(*right));
      left = std::move(node);
      // A chained comparison (`a < b < c`) is not C++ semantics; stop after
      // one and let the leftover token be reported.
      break;
    }
    return left;
  }

  std::optional<ConditionExpr> parseAdditive() {
    auto left = parseMultiplicative();
    if (!left)
      return std::nullopt;
    while (is("+") || is("-")) {
      std::string op = current_.text;
      unsigned column = current_.column;
      advance();
      auto right = parseMultiplicative();
      if (!right)
        return std::nullopt;
      ConditionExpr node;
      node.kind = ConditionExpr::Kind::Binary;
      node.text = op;
      node.line = line_;
      node.column = column;
      node.children.push_back(std::move(*left));
      node.children.push_back(std::move(*right));
      left = std::move(node);
    }
    return left;
  }

  std::optional<ConditionExpr> parseMultiplicative() {
    auto left = parseUnary();
    if (!left)
      return std::nullopt;
    while (is("*") || is("/") || is("%")) {
      std::string op = current_.text;
      unsigned column = current_.column;
      advance();
      auto right = parseUnary();
      if (!right)
        return std::nullopt;
      ConditionExpr node;
      node.kind = ConditionExpr::Kind::Binary;
      node.text = op;
      node.line = line_;
      node.column = column;
      node.children.push_back(std::move(*left));
      node.children.push_back(std::move(*right));
      left = std::move(node);
    }
    return left;
  }

  std::optional<ConditionExpr> parseUnary() {
    if (is("-") || is("!")) {
      std::string op = current_.text;
      unsigned column = current_.column;
      advance();
      auto operand = parseUnary();
      if (!operand)
        return std::nullopt;
      ConditionExpr node;
      node.kind = ConditionExpr::Kind::Unary;
      node.text = op;
      node.line = line_;
      node.column = column;
      node.children.push_back(std::move(*operand));
      return node;
    }
    return parsePrimary();
  }

  std::optional<ConditionExpr> parsePrimary() {
    if (current_.kind == Token::Kind::Integer) {
      ConditionExpr node = make(ConditionExpr::Kind::Integer);
      node.integer = current_.integer;
      node.text = current_.text;
      advance();
      return node;
    }
    if (current_.kind == Token::Kind::String) {
      ConditionExpr node = make(ConditionExpr::Kind::String);
      node.text = current_.text;
      advance();
      return node;
    }
    if (is("(")) {
      advance();
      auto inner = parseOr();
      if (!inner)
        return std::nullopt;
      if (!is(")")) {
        error_ = "missing `)`";
        return std::nullopt;
      }
      advance();
      return inner;
    }
    if (current_.kind == Token::Kind::Identifier) {
      std::string name = current_.text;
      unsigned column = current_.column;
      advance();
      if (name == "old" && is("(")) {
        advance();
        auto inner = parseOr();
        if (!inner)
          return std::nullopt;
        if (!is(")")) {
          error_ = "missing `)` after old(...)";
          return std::nullopt;
        }
        advance();
        ConditionExpr node;
        node.kind = ConditionExpr::Kind::Old;
        node.text = "old";
        node.line = line_;
        node.column = column;
        node.children.push_back(std::move(*inner));
        return node;
      }
      ConditionExpr node;
      node.kind = ConditionExpr::Kind::Path;
      node.line = line_;
      node.column = column;
      node.path.push_back(name);
      while (is(".")) {
        advance();
        if (current_.kind != Token::Kind::Identifier) {
          error_ = "expected a field name after `.`";
          return std::nullopt;
        }
        node.path.push_back(current_.text);
        advance();
      }
      return node;
    }
    if (current_.kind == Token::Kind::End)
      error_ = "unexpected end of clause";
    else
      error_ = "unexpected token `" + current_.text + "`";
    return std::nullopt;
  }

  Lexer lexer_;
  Token current_;
  unsigned line_;
  std::string error_;
};

std::string trim(llvm::StringRef text) {
  size_t begin = 0;
  size_t end = text.size();
  while (begin < end && std::isspace(static_cast<unsigned char>(text[begin])))
    ++begin;
  while (end > begin && std::isspace(static_cast<unsigned char>(text[end - 1])))
    --end;
  return text.substr(begin, end - begin).str();
}

/// Removes the comment punctuation from one line of a raw comment, leaving the
/// content a developer wrote: `/// require x > 0` -> `require x > 0`.
std::string stripComment(llvm::StringRef line) {
  llvm::StringRef text = line;
  // Leading punctuation of line comments, block comments and their
  // continuation lines.
  for (llvm::StringRef prefix : {"///", "//!", "//", "/**", "/*!", "/*", "*"}) {
    if (text.starts_with(prefix)) {
      text = text.drop_front(prefix.size());
      break;
    }
  }
  // A block comment closes on its last line.
  size_t close = text.rfind("*/");
  if (close != llvm::StringRef::npos && text.substr(close) == "*/")
    text = text.substr(0, close);
  return trim(text);
}

/// Column of `clause` inside `line`, 1-based, so two clauses on one line keep
/// distinct locations.
unsigned columnOf(llvm::StringRef line, llvm::StringRef clause) {
  size_t position = line.find(clause);
  if (position == llvm::StringRef::npos)
    return 1;
  return static_cast<unsigned>(position) + 1;
}

} // namespace

//===----------------------------------------------------------------------===//
// ConditionExpr
//===----------------------------------------------------------------------===//

std::string ConditionExpr::sourceText() const {
  switch (kind) {
  case Kind::Integer:
    return text;
  case Kind::String:
    return "\"" + text + "\"";
  case Kind::Path: {
    std::string rendered;
    for (const std::string &segment : path) {
      if (!rendered.empty())
        rendered += ".";
      rendered += segment;
    }
    return rendered;
  }
  case Kind::Old:
    return "old(" + children.front().sourceText() + ")";
  case Kind::Unary:
    return text + children.front().sourceText();
  case Kind::Binary:
  case Kind::Compare:
    return children[0].sourceText() + " " + text + " " + children[1].sourceText();
  }
  return {};
}

//===----------------------------------------------------------------------===//
// Contract::forDecl
//===----------------------------------------------------------------------===//

Contract Contract::forDecl(ASTContext &context, const FunctionDecl *function) {
  Contract contract;
  if (!function)
    return contract;
  const RawComment *raw = context.getRawCommentForDeclNoCache(function);
  if (!raw)
    return contract;

  llvm::StringRef text = raw->getRawText(context.getSourceManager());
  if (!text.contains("@contract"))
    return contract;

  contract.present = true;
  SourceManager &sources = context.getSourceManager();
  std::vector<std::string> prose;
  std::vector<std::string> declared;
  PresumedLoc begin = sources.getPresumedLoc(raw->getBeginLoc());
  unsigned line = begin.isInvalid() ? 1 : begin.getLine();

  for (llvm::StringRef physical : llvm::split(text, '\n')) {
    std::string content = stripComment(physical);
    unsigned currentLine = line++;
    if (content.empty())
      continue;
    if (content == "@contract")
      continue;

    llvm::StringRef body(content);
    bool isRequire = body.starts_with("require ");
    bool isEnsure = body.starts_with("ensure ");
    if (!isRequire && !isEnsure) {
      if (body.starts_with("verify:")) {
        contract.target = trim(body.drop_front(7));
      } else if (body.starts_with("max_downgrade:")) {
        std::string value = trim(body.drop_front(14));
        char *end = nullptr;
        long parsed = std::strtol(value.c_str(), &end, 10);
        if (end && *end == '\0')
          contract.maxDowngrade = static_cast<int>(parsed);
      } else if (body.starts_with("audit:")) {
        // `audit: approved <digest>` — the audit state of a trusted
        // declaration, bound to the content it was checked against.
        llvm::StringRef marker = body.drop_front(6).trim();
        size_t space = marker.find(' ');
        llvm::StringRef status =
            space == llvm::StringRef::npos ? marker : marker.take_front(space);
        if (!status.empty())
          contract.auditStatus = status.str();
        if (space != llvm::StringRef::npos)
          contract.auditDigest = marker.drop_front(space + 1).trim().str();
      } else {
        // Free text: the reason the contract exists.
        prose.push_back(content);
      }
      continue;
    }

    ContractClause clause;
    clause.kind = isRequire ? ContractClause::Kind::Require
                            : ContractClause::Kind::Ensure;
    llvm::StringRef condition =
        body.drop_front(isRequire ? llvm::StringRef("require ").size()
                                  : llvm::StringRef("ensure ").size());
    // `ensure Q on reject` / `require P else reject` restrict the exit the
    // clause observes (DESIGN §4.4).
    for (auto [suffix, state] :
         {std::pair<llvm::StringRef, std::string>{" on reject", "reject"},
          {" on exit", "exit"}, {" else reject", "reject"}}) {
      if (condition.ends_with(suffix)) {
        clause.onReject = true;
        condition = condition.drop_back(suffix.size());
        break;
      }
    }
    if (condition.ends_with(" on return")) {
      clause.on = "return";
      condition = condition.drop_back(10);
    }

    clause.text = trim(condition);
    clause.line = currentLine;
    clause.column = columnOf(physical, clause.text);

    Parser parser(clause.text, clause.line, clause.column);
    if (auto parsed = parser.parse())
      clause.condition = std::move(*parsed);
    else
      clause.error = parser.error();
    declared.push_back(clause.text.empty()
                           ? std::string(isRequire ? "require" : "ensure")
                           : (std::string(isRequire ? "require " : "ensure ") +
                              clause.text));
    contract.clauses.push_back(std::move(clause));
  }

  for (const std::string &line : declared) {
    if (!contract.declaredLines.empty())
      contract.declaredLines += "; ";
    contract.declaredLines += line;
  }
  for (const std::string &line : prose) {
    if (!contract.reason.empty())
      contract.reason += " ";
    contract.reason += line;
  }
  return contract;
}

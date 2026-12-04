//===- Translate.cpp - shared IR to Lean 4 definitions and theorems -------===//
//
// Translation rules (the semantic contract of this backend):
//
//   !vv.int                 -> Int                (mathematical integer)
//   i1                      -> Bool
//   iN (N>1)                -> Int + width bounds (machine integer; every
//                              arithmetic result carries a range obligation)
//   !vv.string              -> String
//   !vv.record<...>         -> a Lean structure with the same fields
//   !vv.snapshot<T>         -> T                  (value semantics)
//
//   vv.int.const            -> integer literal
//   vv.add/sub/mul          -> + / - / *
//   vv.div/rem              -> Int.ediv / Int.emod + a nonzero-divisor
//                              obligation at the operation's location
//   vv.cmp                  -> the corresponding Int/String/Bool comparison
//   vv.snapshot / vv.old    -> the captured value (the pure value slice has no
//                              mutable aliasing; the captured value is copied)
//   vv.field / vv.construct -> structure projection / construction
//   vv.call / func.call     -> the callee's body is inlined recursively; a
//                              recursive call is a translation gap
//   scf.if                  -> if-then-else
//   arith.*                 -> machine integer operations with width bounds
//
// Everything else (containers, maps, floats, opaque calls, unregistered
// operations, multi-block control flow) is a translation gap carrying the
// original operation's source location.  A gap never becomes `proved`.
//
//===----------------------------------------------------------------------===//

#include "Translate.h"

#include "core/ir/VeryVeriDialect.h"
#include "core/ir/VeryVeriOps.h"
#include "core/ir/VeryVeriTypes.h"

#include "mlir/Dialect/Arith/IR/Arith.h"
#include "mlir/Dialect/ControlFlow/IR/ControlFlowOps.h"
#include "mlir/Dialect/Func/IR/FuncOps.h"
#include "mlir/Dialect/SCF/IR/SCF.h"
#include "mlir/IR/BuiltinOps.h"
#include "mlir/IR/Location.h"
#include "llvm/ADT/DenseMap.h"
#include "llvm/ADT/StringExtras.h"
#include "llvm/ADT/StringMap.h"
#include "llvm/ADT/STLExtras.h"
#include "llvm/ADT/StringSet.h"
#include "llvm/Support/Path.h"

#include <algorithm>
#include <functional>
#include <map>
#include <memory>
#include <optional>
#include <string>
#include <vector>

using namespace mlir;
using namespace veryveri::vv;
using namespace veryveri::verification;

namespace veryveri::lean {

std::string SourceLoc::str() const {
  std::string result = file.empty() ? "<unknown>" : file;
  result += ":" + std::to_string(line) + ":" + std::to_string(column);
  return result;
}

bool SourceLoc::likelySame(const SourceLoc &other) const {
  if (line != other.line || line == 0)
    return false;
  if (column != 0 && other.column != 0 && column != other.column)
    return false;
  if (file.empty() || other.file.empty())
    return true;
  if (file == other.file)
    return true;
  return llvm::sys::path::filename(file) ==
         llvm::sys::path::filename(other.file);
}

std::string Gap::describe() const {
  return what + " at " + loc.str();
}

namespace detail {
namespace {

//===----------------------------------------------------------------------===//
// Small utilities
//===----------------------------------------------------------------------===//

std::string sanitizeIdent(llvm::StringRef text, llvm::StringRef fallback) {
  std::string result;
  for (char character : text) {
    if (llvm::isAlnum(character) || character == '_')
      result.push_back(character);
    else
      result.push_back('_');
  }
  if (result.empty())
    result = fallback.str();
  if (llvm::isDigit(result.front()))
    result.insert(result.begin(), '_');
  static const llvm::StringSet<> reserved = {
      "def",        "theorem",   "example",  "fun",       "let",
      "in",         "if",        "then",     "else",      "match",
      "with",       "do",        "end",      "where",     "type",
      "mut",        "forall",    "exists",   "Prop",      "Type",
      "Sort",       "by",        "have",     "show",      "from",
      "at",         "open",      "namespace","section",   "variable",
      "universe",   "instance",  "deriving", "structure", "inductive",
      "class",      "extends",   "private",  "protected", "noncomputable",
      "partial",    "unsafe",    "axiom",    "constant",  "import",
      "export",     "set_option","attribute","macro",     "syntax",
      "elab",       "notation",  "infix",    "prefix",    "postfix",
      "mutual"};
  if (reserved.count(result))
    result += "_";
  return result;
}

std::string escapeLeanString(llvm::StringRef text) {
  std::string result = "\"";
  for (char character : text) {
    switch (character) {
    case '"':
      result += "\\\"";
      break;
    case '\\':
      result += "\\\\";
      break;
    case '\n':
      result += "\\n";
      break;
    case '\t':
      result += "\\t";
      break;
    case '\r':
      result += "\\r";
      break;
    default:
      result.push_back(character);
    }
  }
  result += "\"";
  return result;
}

std::string int128ToString(__int128 value) {
  if (value == 0)
    return "0";
  bool negative = value < 0;
  unsigned __int128 magnitude =
      negative ? static_cast<unsigned __int128>(-(value + 1)) + 1
               : static_cast<unsigned __int128>(value);
  std::string digits;
  while (magnitude > 0) {
    digits.push_back(static_cast<char>('0' + (magnitude % 10)));
    magnitude /= 10;
  }
  if (negative)
    digits.push_back('-');
  std::reverse(digits.begin(), digits.end());
  return digits;
}

bool parseBigInt(llvm::StringRef text, __int128 &out) {
  llvm::StringRef rest = text.trim();
  bool negative = false;
  if (rest.consume_front("-"))
    negative = true;
  else if (rest.consume_front("+")) {
  }
  if (rest.empty())
    return false;
  __int128 value = 0;
  for (char character : rest) {
    if (character < '0' || character > '9')
      return false;
    value = value * 10 + (character - '0');
    if (value < 0)
      return false; // overflow
  }
  out = negative ? -value : value;
  return true;
}

SourceLoc sourceLocOf(Location location) {
  SourceLoc result;
  if (auto fileLoc = dyn_cast<FileLineColLoc>(location)) {
    result.file = fileLoc.getFilename().str();
    result.line = fileLoc.getLine();
    result.column = fileLoc.getColumn();
    return result;
  }
  if (auto fused = dyn_cast<FusedLoc>(location))
    for (Location nested : fused.getLocations()) {
      SourceLoc inner = sourceLocOf(nested);
      if (!inner.file.empty() || inner.line != 0)
        return inner;
    }
  if (auto call = dyn_cast<CallSiteLoc>(location))
    return sourceLocOf(call.getCaller());
  return result;
}

std::string opName(Operation *op) {
  return op->getName().getStringRef().str();
}

__int128 machineLo(unsigned width) { return -(__int128(1) << (width - 1)); }
__int128 machineHi(unsigned width) {
  return (__int128(1) << (width - 1)) - 1;
}

//===----------------------------------------------------------------------===//
// Evaluation nodes: the concrete semantics of a translated term
//===----------------------------------------------------------------------===//

struct EvalNode;

struct Term {
  LeanTypePtr type;
  std::string expr; // Lean expression, self-contained over the parameters
  std::string prop; // a Prop reading of the same value, when it has one
  std::shared_ptr<EvalNode> eval;
};

/// Formal parameter values during a concrete evaluation.
const std::vector<ConcreteValue> *gCurrentArgs = nullptr;
/// While a fold, quantify or any body is checked for closedness, its element and
/// accumulator binders count as closed: they depend on the sequence, and the
/// sequence is checked separately.  Anything else the body reads (a parameter)
/// still makes the whole node open.
bool gCellsClosed = false;

struct EvalNode {
  virtual ~EvalNode() = default;
  virtual ConcreteValue run() const = 0;
  /// The value of a closed boolean expression, when the term is a literal.
  /// Used to recognize `vv.assume %false`, the source's `llvm_unreachable`
  /// marker, and drop that path instead of treating it as a free assumption.
  virtual std::optional<bool> constantBool() const {
    if (!isClosed())
      return std::nullopt;
    ConcreteValue value = run();
    if (!value.defined || value.kind != ConcreteValue::Kind::Bool)
      return std::nullopt;
    return value.b;
  }
  /// The value of a closed integer expression, when the term is a literal.
  virtual std::optional<__int128> constantInt() const {
    if (!isClosed())
      return std::nullopt;
    ConcreteValue value = run();
    if (!value.defined || value.kind != ConcreteValue::Kind::Int)
      return std::nullopt;
    return value.i;
  }
  /// True when the expression reads no parameter and no fold binder, so its
  /// value is fixed regardless of the input.  Constant folding and path
  /// refutation are exactly "closed and evaluated"; anything that reads an
  /// input stays symbolic and its gap is reported.
  virtual bool isClosed() const { return true; }
};

struct VarNode : EvalNode {
  unsigned index;
  explicit VarNode(unsigned index) : index(index) {}
  bool isClosed() const override { return false; }
  ConcreteValue run() const override {
    if (!gCurrentArgs || index >= gCurrentArgs->size())
      return ConcreteValue{};
    return (*gCurrentArgs)[index];
  }
};

struct IntNode : EvalNode {
  __int128 value;
  explicit IntNode(__int128 value) : value(value) {}
  std::optional<__int128> constantInt() const override { return value; }
  ConcreteValue run() const override {
    ConcreteValue result;
    result.kind = ConcreteValue::Kind::Int;
    result.i = value;
    return result;
  }
};

struct BoolNode : EvalNode {
  bool value;
  explicit BoolNode(bool value) : value(value) {}
  ConcreteValue run() const override {
    ConcreteValue result;
    result.kind = ConcreteValue::Kind::Bool;
    result.b = value;
    return result;
  }
  std::optional<bool> constantBool() const override { return value; }
};

struct StringNode : EvalNode {
  std::string value;
  explicit StringNode(std::string value) : value(std::move(value)) {}
  ConcreteValue run() const override {
    ConcreteValue result;
    result.kind = ConcreteValue::Kind::String;
    result.s = value;
    return result;
  }
};

enum class BinKind { Add, Sub, Mul, Div, Rem };

struct BinNode : EvalNode {
  BinKind kind;
  std::shared_ptr<EvalNode> lhs;
  std::shared_ptr<EvalNode> rhs;
  SourceLoc loc;
  /// Machine division truncates toward zero (C/C++); `vv.div` is Euclidean.
  bool truncate = false;
  BinNode(BinKind kind, std::shared_ptr<EvalNode> lhs,
          std::shared_ptr<EvalNode> rhs, SourceLoc loc, bool truncate)
      : kind(kind), lhs(std::move(lhs)), rhs(std::move(rhs)),
        loc(std::move(loc)), truncate(truncate) {}
  bool isClosed() const override { return lhs->isClosed() && rhs->isClosed(); }

  ConcreteValue run() const override {
    ConcreteValue a = lhs->run();
    ConcreteValue b = rhs->run();
    if (!a.defined)
      return a;
    if (!b.defined)
      return b;
    ConcreteValue result;
    result.kind = ConcreteValue::Kind::Int;
    switch (kind) {
    case BinKind::Add:
      result.i = a.i + b.i;
      break;
    case BinKind::Sub:
      result.i = a.i - b.i;
      break;
    case BinKind::Mul:
      result.i = a.i * b.i;
      break;
    case BinKind::Div:
    case BinKind::Rem: {
      if (b.i == 0) {
        result.defined = false;
        result.undefReason = kind == BinKind::Div ? "integer division by zero"
                                                   : "integer remainder by zero";
        result.undefLoc = loc;
        return result;
      }
      __int128 quotient = a.i / b.i;
      __int128 remainder = a.i % b.i;
      if (!truncate && remainder < 0) {
        // Euclidean: the remainder is always in [0, |b|).
        if (b.i > 0) {
          quotient -= 1;
          remainder += b.i;
        } else {
          quotient += 1;
          remainder -= b.i;
        }
      }
      result.i = kind == BinKind::Div ? quotient : remainder;
      break;
    }
    }
    return result;
  }
};

enum class CmpKind { Eq, Ne, Lt, Le, Gt, Ge };

struct CmpNode : EvalNode {
  CmpKind kind;
  std::shared_ptr<EvalNode> lhs;
  std::shared_ptr<EvalNode> rhs;
  bool strings = false;
  std::shared_ptr<EvalNode> recordLhs;
  std::shared_ptr<EvalNode> recordRhs;
  CmpNode(CmpKind kind, std::shared_ptr<EvalNode> lhs,
          std::shared_ptr<EvalNode> rhs, bool strings)
      : kind(kind), lhs(std::move(lhs)), rhs(std::move(rhs)),
        strings(strings) {}
  bool isClosed() const override { return lhs->isClosed() && rhs->isClosed(); }

  static bool equalFields(const ConcreteValue &a, const ConcreteValue &b) {
    if (a.fields.size() != b.fields.size())
      return false;
    for (size_t index = 0; index < a.fields.size(); ++index) {
      if (a.fields[index].first != b.fields[index].first)
        return false;
      const ConcreteValue &left = a.fields[index].second;
      const ConcreteValue &right = b.fields[index].second;
      if (left.kind != right.kind)
        return false;
      switch (left.kind) {
      case ConcreteValue::Kind::Int:
        if (left.i != right.i)
          return false;
        break;
      case ConcreteValue::Kind::Bool:
        if (left.b != right.b)
          return false;
        break;
      case ConcreteValue::Kind::String:
        if (left.s != right.s)
          return false;
        break;
      case ConcreteValue::Kind::Record:
        if (!equalFields(left, right))
          return false;
        break;
      }
    }
    return true;
  }

  ConcreteValue run() const override {
    ConcreteValue a = lhs->run();
    if (!a.defined)
      return a;
    ConcreteValue b = rhs->run();
    if (!b.defined)
      return b;
    bool value = false;
    if (strings) {
      int order = a.s.compare(b.s);
      switch (kind) {
      case CmpKind::Eq: value = order == 0; break;
      case CmpKind::Ne: value = order != 0; break;
      case CmpKind::Lt: value = order < 0; break;
      case CmpKind::Le: value = order <= 0; break;
      case CmpKind::Gt: value = order > 0; break;
      case CmpKind::Ge: value = order >= 0; break;
      }
    } else if (a.kind == ConcreteValue::Kind::Record ||
               b.kind == ConcreteValue::Kind::Record) {
      bool equal = equalFields(a, b);
      value = kind == CmpKind::Eq ? equal : !equal;
    } else if (a.kind == ConcreteValue::Kind::Bool) {
      value = kind == CmpKind::Eq ? (a.b == b.b) : (a.b != b.b);
    } else {
      switch (kind) {
      case CmpKind::Eq: value = a.i == b.i; break;
      case CmpKind::Ne: value = a.i != b.i; break;
      case CmpKind::Lt: value = a.i < b.i; break;
      case CmpKind::Le: value = a.i <= b.i; break;
      case CmpKind::Gt: value = a.i > b.i; break;
      case CmpKind::Ge: value = a.i >= b.i; break;
      }
    }
    ConcreteValue result;
    result.kind = ConcreteValue::Kind::Bool;
    result.b = value;
    return result;
  }
};

struct RangeNode : EvalNode {
  std::shared_ptr<EvalNode> value;
  __int128 lo;
  __int128 hi;
  SourceLoc loc;
  RangeNode(std::shared_ptr<EvalNode> value, __int128 lo, __int128 hi,
            SourceLoc loc)
      : value(std::move(value)), lo(lo), hi(hi), loc(std::move(loc)) {}
  ConcreteValue run() const override {
    ConcreteValue v = value->run();
    if (!v.defined)
      return v;
    if (v.i < lo || v.i > hi) {
      ConcreteValue result;
      result.defined = false;
      result.undefReason =
          "signed integer overflow: " + int128ToString(v.i) +
          " is outside [" + int128ToString(lo) + ", " + int128ToString(hi) +
          "]";
      result.undefLoc = loc;
      return result;
    }
    ConcreteValue result;
    result.kind = ConcreteValue::Kind::Bool;
    result.b = true;
    return result;
  }
};

struct NonzeroNode : EvalNode {
  std::shared_ptr<EvalNode> value;
  SourceLoc loc;
  NonzeroNode(std::shared_ptr<EvalNode> value, SourceLoc loc)
      : value(std::move(value)), loc(std::move(loc)) {}
  ConcreteValue run() const override {
    ConcreteValue v = value->run();
    if (!v.defined)
      return v;
    if (v.i == 0) {
      ConcreteValue result;
      result.defined = false;
      result.undefReason = "division by zero";
      result.undefLoc = loc;
      return result;
    }
    ConcreteValue result;
    result.kind = ConcreteValue::Kind::Bool;
    result.b = true;
    return result;
  }
};

struct LogicNode : EvalNode {
  bool isAnd;
  std::shared_ptr<EvalNode> lhs;
  std::shared_ptr<EvalNode> rhs;
  LogicNode(bool isAnd, std::shared_ptr<EvalNode> lhs,
            std::shared_ptr<EvalNode> rhs)
      : isAnd(isAnd), lhs(std::move(lhs)), rhs(std::move(rhs)) {}
  bool isClosed() const override { return lhs->isClosed() && rhs->isClosed(); }
  ConcreteValue run() const override {
    ConcreteValue a = lhs->run();
    if (!a.defined)
      return a;
    ConcreteValue b = rhs->run();
    if (!b.defined)
      return b;
    ConcreteValue result;
    result.kind = ConcreteValue::Kind::Bool;
    result.b = isAnd ? (a.b && b.b) : (a.b || b.b);
    return result;
  }
  std::optional<bool> constantBool() const override {
    std::optional<bool> a = lhs->constantBool();
    std::optional<bool> b = rhs->constantBool();
    if (!a || !b)
      return std::nullopt;
    return isAnd ? (*a && *b) : (*a || *b);
  }
};

struct NotNode : EvalNode {
  std::shared_ptr<EvalNode> value;
  explicit NotNode(std::shared_ptr<EvalNode> value) : value(std::move(value)) {}
  bool isClosed() const override { return value->isClosed(); }
  ConcreteValue run() const override {
    ConcreteValue a = value->run();
    if (!a.defined)
      return a;
    ConcreteValue result;
    result.kind = ConcreteValue::Kind::Bool;
    result.b = !a.b;
    return result;
  }
  std::optional<bool> constantBool() const override {
    if (std::optional<bool> inner = value->constantBool())
      return !*inner;
    return std::nullopt;
  }
};

struct FieldNode : EvalNode {
  std::shared_ptr<EvalNode> record;
  std::string field;
  FieldNode(std::shared_ptr<EvalNode> record, std::string field)
      : record(std::move(record)), field(std::move(field)) {}
  bool isClosed() const override { return record->isClosed(); }
  ConcreteValue run() const override {
    ConcreteValue value = record->run();
    if (!value.defined)
      return value;
    for (const auto &entry : value.fields)
      if (entry.first == field)
        return entry.second;
    ConcreteValue unknown;
    unknown.defined = false;
    unknown.undefReason = "record has no field " + field;
    return unknown;
  }
};

struct RecordNode : EvalNode {
  std::vector<std::pair<std::string, std::shared_ptr<EvalNode>>> fields;
  bool isClosed() const override {
    for (const auto &field : fields)
      if (!field.second->isClosed())
        return false;
    return true;
  }
  ConcreteValue run() const override {
    ConcreteValue result;
    result.kind = ConcreteValue::Kind::Record;
    for (const auto &field : fields) {
      ConcreteValue value = field.second->run();
      if (!value.defined)
        return value;
      result.fields.emplace_back(field.first, std::move(value));
    }
    return result;
  }
};

struct SeqEmptyNode : EvalNode {
  ConcreteValue run() const override {
    ConcreteValue result;
    result.kind = ConcreteValue::Kind::Seq;
    return result;
  }
};

struct SeqAppendNode : EvalNode {
  std::shared_ptr<EvalNode> sequence;
  std::shared_ptr<EvalNode> element;
  bool isClosed() const override {
    return sequence->isClosed() && element->isClosed();
  }
  SeqAppendNode(std::shared_ptr<EvalNode> sequence, std::shared_ptr<EvalNode> element)
      : sequence(std::move(sequence)), element(std::move(element)) {}
  ConcreteValue run() const override {
    ConcreteValue value = sequence->run();
    if (!value.defined)
      return value;
    ConcreteValue extra = element->run();
    if (!extra.defined)
      return extra;
    value.elements.push_back(std::move(extra));
    return value;
  }
};

struct SeqLenNode : EvalNode {
  std::shared_ptr<EvalNode> sequence;
  bool isClosed() const override { return sequence->isClosed(); }
  explicit SeqLenNode(std::shared_ptr<EvalNode> sequence) : sequence(std::move(sequence)) {}
  ConcreteValue run() const override {
    ConcreteValue value = sequence->run();
    if (!value.defined)
      return value;
    ConcreteValue result;
    result.kind = ConcreteValue::Kind::Int;
    result.i = static_cast<__int128>(value.elements.size());
    return result;
  }
};

/// A list literal built by the translator (an expanded `vv.range`).
struct SeqLitNode : EvalNode {
  std::vector<ConcreteValue> elements;
  ConcreteValue run() const override {
    ConcreteValue value;
    value.kind = ConcreteValue::Kind::Seq;
    value.elements = elements;
    return value;
  }
};

/// `vv.index`: out of bounds is a definedness obligation, so the evaluator
/// reports it as undefined at the operation's location instead of clamping.
struct IndexNode : EvalNode {
  std::shared_ptr<EvalNode> sequence;
  std::shared_ptr<EvalNode> index;
  SourceLoc loc;
  IndexNode(std::shared_ptr<EvalNode> sequence, std::shared_ptr<EvalNode> index,
            SourceLoc loc)
      : sequence(std::move(sequence)), index(std::move(index)), loc(std::move(loc)) {}
  bool isClosed() const override {
    return sequence->isClosed() && index->isClosed();
  }
  ConcreteValue run() const override {
    ConcreteValue items = sequence->run();
    if (!items.defined)
      return items;
    ConcreteValue position = index->run();
    if (!position.defined)
      return position;
    if (position.i < 0 || position.i >= (__int128)items.elements.size()) {
      ConcreteValue undefined;
      undefined.defined = false;
      undefined.undefReason = "index " + int128ToString(position.i) +
                              " is outside [0, " +
                              std::to_string(items.elements.size()) + ")";
      undefined.undefLoc = loc;
      return undefined;
    }
    return items.elements[(size_t)position.i];
  }
};

/// `vv.quantify`: all/any over the body, with the body reading the element
/// through a shared cell.
struct QuantifyNode : EvalNode {
  std::shared_ptr<EvalNode> sequence;
  std::shared_ptr<EvalNode> body;
  std::shared_ptr<ConcreteValue> elementCell;
  bool isAll = true;
  bool isClosed() const override {
    if (!sequence->isClosed())
      return false;
    bool saved = gCellsClosed;
    gCellsClosed = true;
    bool closed = body->isClosed();
    gCellsClosed = saved;
    return closed;
  }
  ConcreteValue run() const override {
    ConcreteValue items = sequence->run();
    if (!items.defined)
      return items;
    ConcreteValue result;
    result.kind = ConcreteValue::Kind::Bool;
    result.b = isAll;
    for (const ConcreteValue &element : items.elements) {
      *elementCell = element;
      ConcreteValue value = body->run();
      if (!value.defined)
        return value;
      if (isAll && !value.b) { result.b = false; return result; }
      if (!isAll && value.b) { result.b = true; return result; }
    }
    return result;
  }
};

struct CellNode : EvalNode {
  std::shared_ptr<ConcreteValue> cell;
  explicit CellNode(std::shared_ptr<ConcreteValue> cell) : cell(std::move(cell)) {}
  ConcreteValue run() const override { return *cell; }
  // A fold binder: closed only while the enclosing body is being checked.
  bool isClosed() const override { return gCellsClosed; }
};

/// Left fold over a finite sequence; the body reads the element and the
/// accumulator through shared cells that this node refills for every step.
struct FoldNode : EvalNode {
  std::shared_ptr<EvalNode> sequence;
  std::shared_ptr<EvalNode> init;
  std::shared_ptr<EvalNode> body;
  std::shared_ptr<ConcreteValue> elementCell;
  std::shared_ptr<ConcreteValue> accCell;
  bool isClosed() const override {
    if (!sequence->isClosed() || !init->isClosed())
      return false;
    bool saved = gCellsClosed;
    gCellsClosed = true;
    bool closed = body->isClosed();
    gCellsClosed = saved;
    return closed;
  }
  ConcreteValue run() const override {
    ConcreteValue items = sequence->run();
    if (!items.defined)
      return items;
    ConcreteValue acc = init->run();
    if (!acc.defined)
      return acc;
    for (const ConcreteValue &element : items.elements) {
      *elementCell = element;
      *accCell = acc;
      acc = body->run();
      if (!acc.defined)
        return acc;
    }
    return acc;
  }
};

struct IteNode : EvalNode {
  std::shared_ptr<EvalNode> cond;
  std::shared_ptr<EvalNode> thenValue;
  std::shared_ptr<EvalNode> elseValue;
  bool isClosed() const override {
    return cond->isClosed() && thenValue->isClosed() && elseValue->isClosed();
  }
  IteNode(std::shared_ptr<EvalNode> cond, std::shared_ptr<EvalNode> thenValue,
          std::shared_ptr<EvalNode> elseValue)
      : cond(std::move(cond)), thenValue(std::move(thenValue)),
        elseValue(std::move(elseValue)) {}
  ConcreteValue run() const override {
    ConcreteValue c = cond->run();
    if (!c.defined)
      return c;
    return c.b ? thenValue->run() : elseValue->run();
  }
};

Term makeTerm(LeanTypePtr type, std::string expr, std::string prop,
              std::shared_ptr<EvalNode> eval) {
  Term term;
  term.type = std::move(type);
  term.expr = std::move(expr);
  term.prop = std::move(prop);
  term.eval = std::move(eval);
  return term;
}

/// The Prop reading of a value: comparisons and boolean connectives keep their
/// logical form, everything else is compared against `true`.
std::string propOf(const Term &term) {
  if (!term.prop.empty())
    return term.prop;
  return "(" + term.expr + ") = true";
}

Term comparison(const Term &lhs, const Term &rhs, CmpKind kind,
                LeanTypePtr resultType, Location loc) {
  (void)loc;
  std::string op;
  switch (kind) {
  case CmpKind::Eq: op = "="; break;
  case CmpKind::Ne: op = "≠"; break;
  case CmpKind::Lt: op = "<"; break;
  case CmpKind::Le: op = "≤"; break;
  case CmpKind::Gt: op = ">"; break;
  case CmpKind::Ge: op = "≥"; break;
  }
  std::string prop = "(" + lhs.expr + ") " + op + " (" + rhs.expr + ")";
  bool isString = lhs.type->kind == TypeKind::String;
  bool isRecord = lhs.type->kind == TypeKind::Record;
  if (isRecord && kind != CmpKind::Eq && kind != CmpKind::Ne)
    return makeTerm(resultType, "", "False", nullptr);
  auto eval = std::make_shared<CmpNode>(kind, lhs.eval, rhs.eval, isString);
  return makeTerm(resultType, "decide (" + prop + ")", prop, eval);
}

/// `xor` on Bool, with an evaluator that matches `Bool.xor`.
struct XorNode : EvalNode {
  std::shared_ptr<EvalNode> lhs;
  std::shared_ptr<EvalNode> rhs;
  XorNode(std::shared_ptr<EvalNode> lhs, std::shared_ptr<EvalNode> rhs)
      : lhs(std::move(lhs)), rhs(std::move(rhs)) {}
  bool isClosed() const override { return lhs->isClosed() && rhs->isClosed(); }
  ConcreteValue run() const override {
    ConcreteValue a = lhs->run();
    if (!a.defined)
      return a;
    ConcreteValue b = rhs->run();
    if (!b.defined)
      return b;
    ConcreteValue result;
    result.kind = ConcreteValue::Kind::Bool;
    result.b = a.b != b.b;
    return result;
  }
};

//===----------------------------------------------------------------------===//
// Translation state
//===----------------------------------------------------------------------===//

struct PendingObligation {
  bool onReject = false;
  std::string name;
  std::string description;
  SourceLoc loc;
  Term term;
  LeanTypePtr type;
};

struct OpState {
  ModuleOp module;
  llvm::DenseMap<Type, LeanTypePtr> types;
  llvm::StringMap<func::FuncOp> functions;
  std::vector<std::string> recordDecls;
  std::vector<Gap> gaps;
  std::vector<PendingObligation> obligations;
  std::vector<::veryveri::verification::TrustedScope> trustedScopes;
  std::vector<std::string> assumptions;
  std::vector<std::string> callStack;
  std::string paramDecls; // "(x0 : Int) (x1 : Bool)"
  std::string paramArgs;  // "x0 x1"
  unsigned obligationCounter = 0;
  std::vector<__int128> intLiterals;
  std::vector<std::string> stringLiterals;
  bool failed = false;
  bool usedEuclideanDivision = false;
  /// Path forcing (per-path verdicts): see `buildClaimModel`.
  const std::vector<unsigned> *script = nullptr;
  PathTrace *trace = nullptr;
  size_t scriptPosition = 0;
  unsigned foldCounter = 0;
  std::vector<FoldSite> foldSites;
  unsigned quantifyCounter = 0;
  unsigned binderDepth = 0;
  /// Callees whose bodies were compiled, in order; sliced per path.
  std::vector<std::string> calleeLog;
  /// An inlined callee path was dropped because the source marks it unreachable.
  bool pathExcluded = false;
  /// Edge conditions (and their source-term descriptions) chosen by the path
  /// script inside inlined callees; they become hypotheses of the claim.
  std::vector<Term> forcedConditions;
  /// The task's published summaries, and the conditions established so far on
  /// the path (call premises are checked against them).
  const verification::Task *task = nullptr;
  std::vector<Term> established;
  std::vector<std::pair<Term, std::string>> summaryFacts;
  std::vector<std::pair<LeanTypePtr, std::string>> freshValues;
  unsigned paramBase = 0;
  std::vector<std::string> usedTheorems;
  std::vector<std::string> inlinedFunctions;
  std::vector<std::string> hintNotes;
  bool noNormalExit = false;
  SourceLoc noNormalExitLoc;
  std::string noNormalExitReason;
  Term noNormalExitCondition;
  bool guardConditions = false;
  std::vector<std::string> forcedTexts;

  LeanTypePtr intType() {
    return std::make_shared<LeanType>(LeanType{TypeKind::Int, "Int", 0, {}, {},
                                              {}});
  }
  LeanTypePtr boolType() {
    return std::make_shared<LeanType>(LeanType{TypeKind::Bool, "Bool", 0, {}, {},
                                              {}});
  }
  LeanTypePtr stringType() {
    return std::make_shared<LeanType>(
        LeanType{TypeKind::String, "String", 0, {}, {}, {}});
  }

  void gap(Location loc, std::string what) {
    gaps.push_back(Gap{sourceLocOf(loc), std::move(what)});
    failed = true;
  }

  LeanTypePtr typeOf(Type type, Location loc);
};

/// Records the Lean structure for a record type once.
LeanTypePtr OpState::typeOf(Type type, Location loc) {
  if (auto it = types.find(type); it != types.end())
    return it->second;

  LeanTypePtr result;
  if (isa<IntType>(type)) {
    result = intType();
  } else if (isa<StringType>(type)) {
    result = stringType();
  } else if (auto sequence = dyn_cast<SeqType>(type)) {
    // !vv.seq<T> is a Lean list of the element type.
    LeanTypePtr element = typeOf(sequence.getElementType(), loc);
    auto list = std::make_shared<LeanType>(LeanType{});
    list->kind = TypeKind::Seq;
    list->lean = "(List " + element->lean + ")";
    list->fieldTypes.push_back(element);
    result = list;
  } else if (auto snapshot = dyn_cast<SnapshotType>(type)) {
    result = typeOf(snapshot.getElementType(), loc);
  } else if (auto integer = dyn_cast<IntegerType>(type)) {
    if (integer.getWidth() == 1) {
      result = boolType();
    } else {
      auto machine = std::make_shared<LeanType>(LeanType{});
      machine->kind = TypeKind::MachineInt;
      machine->lean = "Int";
      machine->width = integer.getWidth();
      result = machine;
    }
  } else if (auto record = dyn_cast<RecordType>(type)) {
    auto structure = std::make_shared<LeanType>(LeanType{});
    structure->kind = TypeKind::Record;
    llvm::SmallVector<StringRef> names = getRecordFieldNames(record);
    for (auto [index, fieldType] : llvm::enumerate(record.getFieldTypes())) {
      std::string sourceName =
          index < names.size() ? names[index].str() : ("f" + std::to_string(index));
      std::string leanName = sanitizeIdent(sourceName, "f");
      // Keep field names unique inside one structure.
      std::string unique = leanName;
      unsigned suffix = 1;
      while (std::find(structure->fieldLean.begin(), structure->fieldLean.end(),
                       unique) != structure->fieldLean.end())
        unique = leanName + std::to_string(suffix++);
      structure->fieldSource.push_back(sourceName);
      structure->fieldLean.push_back(unique);
      structure->fieldTypes.push_back(typeOf(fieldType, loc));
    }
    std::string canonical;
    for (size_t index = 0; index < structure->fieldSource.size(); ++index)
      canonical += structure->fieldSource[index] + ":";
    uint64_t hash = 1469598103934665603ull;
    for (unsigned char byte : llvm::StringRef(canonical).bytes()) {
      hash ^= byte;
      hash *= 1099511628211ull;
    }
    structure->lean = "VvRec_" + llvm::utohexstr(hash).substr(0, 12);
    std::string decl = "structure " + structure->lean + " where\n";
    for (size_t index = 0; index < structure->fieldLean.size(); ++index) {
      decl += "  " + structure->fieldLean[index] + " : " +
              structure->fieldTypes[index]->lean + "\n";
    }
    decl += "  deriving Repr, DecidableEq, BEq\n";
    recordDecls.push_back(std::move(decl));
    result = structure;
  }

  if (!result) {
    std::string text;
    llvm::raw_string_ostream stream(text);
    type.print(stream);
    gap(loc, "type '" + stream.str() +
                 "' is not modelled by the Lean backend (translation gap)");
    // Return Int as a placeholder so that translation can continue and the
    // gap is reported; the claim can never be `proved` with a gap present.
    return intType();
  }
  types[type] = result;
  return result;
}

/// Adds the defining operations of `root` and their transitive operands to the
/// slice.  A region-bearing operation contributes its whole body: its value is
/// defined by the region's yields.
void collectSlice(Value root, llvm::DenseSet<Operation *> &slice) {
  llvm::SmallVector<Operation *> worklist;
  auto add = [&](Operation *op) {
    if (op && slice.insert(op).second)
      worklist.push_back(op);
  };
  add(root.getDefiningOp());
  while (!worklist.empty()) {
    Operation *current = worklist.pop_back_val();
    for (Value operand : current->getOperands())
      add(operand.getDefiningOp());
    // Nested regions are scanned recursively: an operation reachable only as a
    // nested op must still have its own regions collected, otherwise a `vv.cmp`
    // inside a nested `scf.if` looks unmodelled.
    for (Region &region : current->getRegions())
      for (Block &block : region)
        for (Operation &nested : block)
          add(&nested);
  }
}

/// The structure name declared by a `structure <name> where` line.
std::string recordDeclName(const std::string &decl) {
  const std::string prefix = "structure ";
  size_t start = decl.find(prefix);
  if (start == std::string::npos)
    return decl;
  start += prefix.size();
  size_t end = decl.find(" where", start);
  return decl.substr(start, end == std::string::npos ? std::string::npos
                                                     : end - start);
}

/// Appends the structures of `from` that `into` does not declare yet, keeping
/// each list's dependency order.  Every OpState that contributes generated text
/// has its own record list; a structure mentioned only by a function
/// definition or a summary must still be declared in the file.
void mergeRecordDecls(std::vector<std::string> &into,
                      const std::vector<std::string> &from) {
  llvm::StringSet<> known;
  for (const std::string &decl : into)
    known.insert(recordDeclName(decl));
  for (const std::string &decl : from)
    if (known.insert(recordDeclName(decl)).second)
      into.push_back(decl);
}

//===----------------------------------------------------------------------===//
// Expression compiler
//===----------------------------------------------------------------------===//

class Compiler {
public:
  enum class Mode { ClaimPrefix, FunctionDef, InlinedCallee };

  Compiler(OpState &state, Mode mode) : st(state), mode(mode) {}

  llvm::DenseMap<Value, Term> env;
  bool failed = false;
  /// When set, only operations in this dependency slice are translated.
  /// Contract clauses are always visited because they are executed even when
  /// their value does not feed the observed predicate.
  llvm::DenseSet<Operation *> *slice = nullptr;

  static bool alwaysVisited(Operation *op) {
    return isa<RequireOp>(op) || isa<AssumeOp>(op) || isa<EnsureOp>(op) ||
           isa<ObserveOp>(op) || isa<TrustScopeOp>(op) ||
           op->hasTrait<OpTrait::IsTerminator>();
  }

  bool skipped(Operation *op) const {
    return slice && !slice->contains(op) && !alwaysVisited(op);
  }

  bool compileBlock(Block &block, Operation *stop, Term *returnValue);

  /// One acyclic path from the callee entry to a `func.return`.
  struct PathResult {
    Term value;
    Term condition;        // conjunction of the branch and assume conditions
    bool hasCondition = false;
  };

  /// Translates a whole function body.  A single-block body keeps the direct
  /// path; a CFG body is explored path by path with block arguments replaced
  /// by the incoming values on each edge.
  bool compileBody(func::FuncOp function, llvm::ArrayRef<Term> arguments,
                   Term *returned);

  bool exploreBlock(Block *block, llvm::DenseMap<Value, Term> env,
                    std::vector<Term> conditions,
                    llvm::DenseSet<Block *> visited,
                    std::vector<PathResult> &paths, unsigned &budget);
  bool bindBlockArguments(Block *destination, mlir::ValueRange operands,
                          llvm::DenseMap<Value, Term> &env, Location loc);
  Term conjoin(llvm::ArrayRef<Term> conditions);
  Term negate(const Term &condition);
  /// Reports a refusal both at the call site and at the callee's own body, so
  /// the report names the production construct that is not modelled.
  bool failCallee(Location callLoc, func::FuncOp callee, std::string message);

  bool compileOp(Operation *op);
  bool compileRegionValue(Region &region, Term *out);
  bool inlineCall(Operation *call, FlatSymbolRefAttr callee, ValueRange operands,
                  ResultRange results, Location loc);

  bool termFor(Value value, Term *out) {
    if (value == nullptr) {
      st.gap(UnknownLoc::get(st.module.getContext()), "missing operand");
      return false;
    }
    auto it = env.find(value);
    if (it != env.end()) {
      *out = it->second;
      return true;
    }
    if (Operation *definition = value.getDefiningOp())
      return fail(definition->getLoc(),
                  "value produced by '" + opName(definition) +
                      "' is not translated (dependency slice gap)");
    return fail(value.getLoc(),
                "value defined by control flow the Lean backend does not model "
                "(block argument of a join)");
  }

  bool fail(Location loc, std::string what) {
    st.gap(loc, std::move(what));
    failed = true;
    return false;
  }

private:
  OpState &st;
  Mode mode;

  Term intConstant(__int128 value, Location loc);
  bool compileBinary(Operation *op, BinKind kind, bool needsNonzero,
                     Location loc);
  bool compileMachineBinary(Operation *op, BinKind kind, bool needsNonzero,
                            Location loc);
  bool compileIf(scf::IfOp op);
  void addObligation(std::string description, Location loc, Term term);
};

/// A default value of a Lean type, used as the pad argument of `List.getD`:
/// the in-bounds obligation makes it unreachable in any proved claim.
std::string defaultLiteral(const LeanType &type) {
  switch (type.kind) {
  case TypeKind::Int:
  case TypeKind::MachineInt:
    return "0";
  case TypeKind::Bool:
    return "false";
  case TypeKind::String:
    return "\"\"";
  case TypeKind::Seq:
    return "([] : " + type.lean + ")";
  case TypeKind::Record: {
    std::string text = "({ ";
    for (size_t index = 0; index < type.fieldLean.size(); ++index)
      text += type.fieldLean[index] + " := " +
              defaultLiteral(*type.fieldTypes[index]) + ", ";
    text += "} : " + type.lean + ")";
    return text;
  }
  }
  return "0";
}

Term Compiler::intConstant(__int128 value, Location loc) {
  st.intLiterals.push_back(value);
  auto node = std::make_shared<IntNode>(value);
  // The annotation matters: with no expected type Lean would elaborate a closed
  // literal expression at Nat, where subtraction truncates (`0 - 1 = 0`).
  return makeTerm(st.intType(), "(" + int128ToString(value) + " : Int)", "",
                  node);
}

void Compiler::addObligation(std::string description, Location loc, Term term) {
  PendingObligation obligation;
  obligation.name =
      "vv_obl_" + std::to_string(st.obligationCounter++);
  obligation.description = std::move(description);
  obligation.loc = sourceLocOf(loc);
  obligation.term = std::move(term);
  st.obligations.push_back(std::move(obligation));
}

bool Compiler::compileBlock(Block &block, Operation *stop, Term *returnValue) {
  for (Operation &op : block) {
    if (&op == stop)
      return true;
    if (auto ret = dyn_cast<func::ReturnOp>(op)) {
      if (ret.getNumOperands() == 0) {
        // A void return carries no value; callers that need one (a `vv.call`
        // expecting a result) report their own gap.
        *returnValue = Term{};
        return true;
      }
      if (ret.getNumOperands() != 1) {
        return fail(op.getLoc(),
                    "a function with " +
                        std::to_string(ret.getNumOperands()) +
                        " return values is not modelled (expected exactly one)");
      }
      return termFor(ret.getOperand(0), returnValue);
    }
    if (op.hasTrait<OpTrait::IsTerminator>()) {
      return fail(op.getLoc(), "control flow operation '" + opName(&op) +
                                   "' is not modelled by the Lean backend");
    }
    if (skipped(&op))
      continue;
    if (!compileOp(&op))
      return false;
  }
  return true;
}

Term Compiler::conjoin(llvm::ArrayRef<Term> conditions) {
  std::string prop;
  std::shared_ptr<EvalNode> eval;
  for (const Term &condition : conditions) {
    if (!prop.empty())
      prop += " ∧ ";
    prop += "(" + propOf(condition) + ")";
    eval = eval ? std::make_shared<LogicNode>(/*isAnd=*/true, eval, condition.eval)
                : condition.eval;
  }
  if (conditions.empty())
    return makeTerm(st.boolType(), "true", "True",
                    std::make_shared<BoolNode>(true));
  return makeTerm(st.boolType(), "", prop, eval);
}

Term Compiler::negate(const Term &condition) {
  std::string prop = "¬ (" + propOf(condition) + ")";
  return makeTerm(st.boolType(), "decide (" + prop + ")", prop,
                  std::make_shared<NotNode>(condition.eval));
}

bool Compiler::failCallee(Location callLoc, func::FuncOp callee,
                          std::string message) {
  SourceLoc callSite = sourceLocOf(callLoc);
  SourceLoc body = sourceLocOf(callee.getLoc());
  st.gap(callLoc, "call to '" + callee.getSymName().str() + "' at " +
                      callSite.str() + ": " + message);
  if (!body.likelySame(callSite))
    st.gap(callee.getLoc(),
           "in '" + callee.getSymName().str() + "' (callee body): " + message);
  failed = true;
  return false;
}

bool Compiler::bindBlockArguments(Block *destination,
                                  mlir::ValueRange operands,
                                  llvm::DenseMap<Value, Term> &env,
                                  Location loc) {
  if (destination->getNumArguments() != operands.size())
    return fail(loc, "control-flow edge passes " +
                         std::to_string(operands.size()) +
                         " values to a block with " +
                         std::to_string(destination->getNumArguments()) +
                         " arguments");
  for (auto [index, operand] : llvm::enumerate(operands)) {
    Term value;
    if (!termFor(operand, &value))
      return false;
    Value argument = destination->getArgument(index);
    LeanTypePtr expected = st.typeOf(argument.getType(), loc);
    if (value.type->lean != expected->lean)
      return fail(loc, "block argument " + std::to_string(index) +
                           " expects '" + expected->lean + "' but the edge "
                           "passes '" + value.type->lean + "'");
    env[argument] = value;
  }
  return true;
}

bool Compiler::exploreBlock(Block *block, llvm::DenseMap<Value, Term> env,
                            std::vector<Term> conditions,
                            llvm::DenseSet<Block *> visited,
                            std::vector<PathResult> &paths, unsigned &budget) {
  Compiler local(st, mode);
  local.slice = slice;
  local.env = std::move(env);

  Operation *terminator = block->getTerminator();
  if (!terminator)
    return local.fail(Location(UnknownLoc::get(st.module.getContext())),
                      "block without a terminator");

  for (Operation &op : *block) {
    if (budget == 0)
      return local.fail(op.getLoc(),
                        "callee has too many execution paths to model "
                        "(path budget exhausted)");
    --budget;

    if (&op == terminator) {
      if (auto ret = dyn_cast<func::ReturnOp>(&op)) {
        if (ret.getNumOperands() != 1)
          return local.fail(op.getLoc(),
                            "a return of " +
                                std::to_string(ret.getNumOperands()) +
                                " values is not modelled (expected one)");
        PathResult path;
        if (!local.termFor(ret.getOperand(0), &path.value))
          return false;
        path.condition = local.conjoin(conditions);
        path.hasCondition = !conditions.empty();
        paths.push_back(std::move(path));
        if (paths.size() > 128)
          return local.fail(op.getLoc(),
                            "callee has more than 128 execution paths; the "
                            "Lean backend does not model that shape");
        return true;
      }
      if (auto conditional = dyn_cast<cf::CondBranchOp>(&op)) {
        Term condition;
        if (!local.termFor(conditional.getCondition(), &condition))
          return false;

        // Refutability: an edge is not a path when its condition is closed and
        // false, or when it is the complement of a condition the claim has
        // already established (an entry clause or a path condition).  A gap
        // behind a refuted edge therefore does not block the claim, and the
        // edge costs no path budget.  Nothing is assumed: either the condition
        // folds to false or the established hypothesis contradicts it.
        auto refuted = [&](const Term &edge) {
          std::optional<bool> c =
              edge.eval ? edge.eval->constantBool() : std::nullopt;
          if (c && !*c)
            return true;
          std::string prop = propOf(edge);
          for (const Term &known : st.established) {
            std::string establishedProp = propOf(known);
            if (establishedProp == "¬ (" + prop + ")" ||
                prop == "¬ (" + establishedProp + ")")
              return true;
          }
          return false;
        };

        // Per-path mode: follow only the scripted edge of this branch and keep
        // its condition as a hypothesis of the claim.
        if (st.script && mode == Mode::InlinedCallee) {
          unsigned choice = st.scriptPosition < st.script->size()
                                ? (*st.script)[st.scriptPosition]
                                : 0;
          ++st.scriptPosition;
          if (st.trace) {
            st.trace->choices.push_back(choice);
            st.trace->arity.push_back(2);
          }
          bool takeTrue = choice == 0;
          // A refuted edge is not a path in either mode: the script is skipped,
          // contributes no finding and costs no budget.
          if (refuted(takeTrue ? condition : local.negate(condition))) {
            st.pathExcluded = true;
            return true;
          }
          Block *dest =
              takeTrue ? conditional.getTrueDest() : conditional.getFalseDest();
          ValueRange destOperands = takeTrue ? conditional.getTrueDestOperands()
                                             : conditional.getFalseDestOperands();
          llvm::DenseMap<Value, Term> branchEnv = local.env;
          if (!local.bindBlockArguments(dest, destOperands, branchEnv,
                                        op.getLoc()))
            return false;
          if (visited.contains(dest))
            return local.fail(op.getLoc(),
                              "control-flow loop back to a block already on "
                              "this path; loops are not modelled");
          llvm::DenseSet<Block *> branchVisited = visited;
          branchVisited.insert(dest);
          st.forcedConditions.push_back(takeTrue ? condition
                                                 : local.negate(condition));
          st.forcedTexts.push_back(
              std::string(takeTrue ? "then" : "else") +
              "-edge of `cf.cond_br` at " + sourceLocOf(op.getLoc()).str() +
              " in @" + (st.callStack.empty() ? std::string() : st.callStack.back()));
          return local.exploreBlock(dest, std::move(branchEnv),
                                    std::move(conditions),
                                    std::move(branchVisited), paths, budget);
        }

        bool trueRefuted = refuted(condition);
        bool falseRefuted = refuted(local.negate(condition));
        // True edge: the branch condition joins the path condition.
        if (!trueRefuted) {
          llvm::DenseMap<Value, Term> branchEnv = local.env;
          if (!local.bindBlockArguments(conditional.getTrueDest(),
                                        conditional.getTrueDestOperands(),
                                        branchEnv, op.getLoc()))
            return false;
          llvm::DenseSet<Block *> branchVisited = visited;
          if (branchVisited.contains(conditional.getTrueDest()))
            return local.fail(op.getLoc(),
                              "control-flow loop back to a block already on "
                              "this path; loops are not modelled");
          branchVisited.insert(conditional.getTrueDest());
          std::vector<Term> branchConditions = conditions;
          branchConditions.push_back(condition);
          if (!local.exploreBlock(conditional.getTrueDest(),
                                  std::move(branchEnv),
                                  std::move(branchConditions),
                                  std::move(branchVisited), paths, budget))
            return false;
        }
        // False edge: the negated branch condition joins the path condition.
        if (!falseRefuted) {
          llvm::DenseMap<Value, Term> branchEnv = local.env;
          if (!local.bindBlockArguments(conditional.getFalseDest(),
                                        conditional.getFalseDestOperands(),
                                        branchEnv, op.getLoc()))
            return false;
          llvm::DenseSet<Block *> branchVisited = visited;
          if (branchVisited.contains(conditional.getFalseDest()))
            return local.fail(op.getLoc(),
                              "control-flow loop back to a block already on "
                              "this path; loops are not modelled");
          branchVisited.insert(conditional.getFalseDest());
          std::vector<Term> branchConditions = conditions;
          branchConditions.push_back(local.negate(condition));
          if (!local.exploreBlock(conditional.getFalseDest(),
                                  std::move(branchEnv),
                                  std::move(branchConditions),
                                  std::move(branchVisited), paths, budget))
            return false;
        }
        return true;
      }
      if (auto branch = dyn_cast<cf::BranchOp>(&op)) {
        llvm::DenseMap<Value, Term> branchEnv = local.env;
        if (!local.bindBlockArguments(branch.getDest(), branch.getDestOperands(),
                                      branchEnv, op.getLoc()))
          return false;
        llvm::DenseSet<Block *> branchVisited = visited;
        if (branchVisited.contains(branch.getDest()))
          return local.fail(op.getLoc(),
                            "control-flow loop back to a block already on this "
                            "path; loops are not modelled");
        branchVisited.insert(branch.getDest());
        return local.exploreBlock(branch.getDest(), std::move(branchEnv),
                                  std::move(conditions),
                                  std::move(branchVisited), paths, budget);
      }
      return local.fail(op.getLoc(), "control-flow operation '" + opName(&op) +
                                         "' is not modelled by the Lean backend");
    }

    if (auto assume = dyn_cast<AssumeOp>(&op)) {
      Term condition;
      if (!local.termFor(assume.getCondition(), &condition))
        return false;
      // `vv.assume %false` is the source's `llvm_unreachable` marker: the path
      // has no behaviour to model, so it is excluded rather than assumed.
      std::optional<bool> constant =
          condition.eval ? condition.eval->constantBool() : std::nullopt;
      if (constant && !*constant) {
        st.pathExcluded = true;
        if (!assume.getReason().empty())
          st.assumptions.push_back(
              "path excluded at " + sourceLocOf(op.getLoc()).str() + ": " +
              assume.getReason().str());
        return true;
      }
      conditions.push_back(condition);
      if (!assume.getReason().empty())
        st.assumptions.push_back("assumed at " + sourceLocOf(op.getLoc()).str() +
                                 ": " + assume.getReason().str());
      continue;
    }

    if (local.skipped(&op))
      continue;
    if (!local.compileOp(&op)) {
      failed = true;
      return false;
    }
  }
  return local.fail(Location(UnknownLoc::get(st.module.getContext())),
                    "block is not terminated");
}

bool Compiler::compileBody(func::FuncOp function,
                           llvm::ArrayRef<Term> arguments, Term *returned) {
  if (function.getBody().empty())
    return failCallee(function.getLoc(), function,
                      "the function has no body to inline (translation gap)");
  Block &entry = function.getBody().front();
  if (arguments.size() != entry.getNumArguments())
    return failCallee(function.getLoc(), function,
                      "the call passes " + std::to_string(arguments.size()) +
                          " arguments but the function takes " +
                          std::to_string(entry.getNumArguments()));

  // Recursion guard: the callee is on the stack until its body is translated.
  st.callStack.push_back(function.getSymName().str());
  st.calleeLog.push_back(function.getSymName().str());

  bool ok = true;
  if (function.getBody().hasOneBlock()) {
    this->env.clear();
    for (auto [index, argument] : llvm::enumerate(entry.getArguments())) {
      LeanTypePtr expected = st.typeOf(argument.getType(), argument.getLoc());
      if (arguments[index].type->lean != expected->lean) {
        ok = failCallee(function.getLoc(), function,
                        "argument " + std::to_string(index) + " has type '" +
                            arguments[index].type->lean + "' but the parameter "
                            "is '" + expected->lean + "'");
        break;
      }
      this->env[argument] = arguments[index];
    }
    if (ok)
      ok = compileBlock(entry, nullptr, returned);
  } else {
    std::vector<PathResult> paths;
    unsigned budget = 4096;
    llvm::DenseSet<Block *> visited;
    visited.insert(&entry);
    llvm::DenseMap<Value, Term> environment;
    for (auto [index, argument] : llvm::enumerate(entry.getArguments())) {
      LeanTypePtr expected = st.typeOf(argument.getType(), argument.getLoc());
      if (arguments[index].type->lean != expected->lean) {
        ok = failCallee(function.getLoc(), function,
                        "argument " + std::to_string(index) + " has type '" +
                            arguments[index].type->lean + "' but the parameter "
                            "is '" + expected->lean + "'");
        break;
      }
      environment[argument] = arguments[index];
    }
    Compiler local(st, mode);
    local.slice = slice;
    if (ok) {
      ok = local.exploreBlock(&entry, std::move(environment), {},
                              std::move(visited), paths, budget);
      if (!ok)
        failed = true;
    }
    if (ok) {
      if (paths.empty()) {
        if (st.trace && st.pathExcluded)
          st.trace->excluded = true;
        ok = failCallee(function.getLoc(), function,
                        "no path through the callee reaches a return; the "
                        "backend does not model non-terminating callees");
      } else {
        for (const PathResult &path : paths)
          if (path.value.type->lean != paths.front().value.type->lean) {
            ok = failCallee(function.getLoc(), function,
                            "return values of different types are not modelled "
                            "(one return path yields '" +
                                path.value.type->lean + "', another '" +
                                paths.front().value.type->lean + "')");
            break;
          }
      }
    }
    if (ok) {
      Term result = paths.back().value;
      for (size_t index = paths.size() - 1; index-- > 0;) {
        const PathResult &path = paths[index];
        auto eval = std::make_shared<IteNode>(path.condition.eval,
                                              path.value.eval, result.eval);
        result = makeTerm(path.value.type,
                          "(if (" + propOf(path.condition) + ") then (" +
                              path.value.expr + ") else (" + result.expr + "))",
                          "", eval);
      }
      *returned = result;
    }
  }

  st.callStack.pop_back();
  return ok;
}

bool Compiler::compileRegionValue(Region &region, Term *out) {
  if (!region.hasOneBlock())
    return fail(region.getLoc(), "region with several blocks is not modelled");
  Block &block = region.front();
  for (Operation &op : block) {
    if (auto yield = dyn_cast<scf::YieldOp>(op)) {
      if (yield.getNumOperands() != 1)
        return fail(op.getLoc(),
                    "`scf.yield` of " +
                        std::to_string(yield.getNumOperands()) +
                        " values is not modelled (expected one)");
      return termFor(yield.getOperand(0), out);
    }
    if (op.hasTrait<OpTrait::IsTerminator>())
      return fail(op.getLoc(), "nested terminator '" + opName(&op) +
                                   "' is not modelled");
    if (skipped(&op))
      continue;
    if (!compileOp(&op))
      return false;
  }
  return fail(region.getLoc(), "region without `scf.yield`");
}

bool Compiler::compileIf(scf::IfOp op) {
  Term cond;
  if (!termFor(op.getCondition(), &cond))
    return false;
  Term thenValue, elseValue;
  if (!compileRegionValue(op.getThenRegion(), &thenValue))
    return false;
  if (!compileRegionValue(op.getElseRegion(), &elseValue))
    return false;

  std::string condExpr = !cond.prop.empty() ? "(" + cond.prop + ")"
                         : "(" + cond.expr + " = true)";
  if (op.getNumResults() != 1)
    return fail(op.getLoc(),
                "`scf.if` with " + std::to_string(op.getNumResults()) +
                    " results is not modelled (expected one)");
  if (!thenValue.type || !elseValue.type ||
      thenValue.type->lean != elseValue.type->lean)
    return fail(op.getLoc(), "`scf.if` branches have different types");

  auto eval = std::make_shared<IteNode>(cond.eval, thenValue.eval,
                                        elseValue.eval);
  Term result = makeTerm(thenValue.type,
                         "(if " + condExpr + " then (" + thenValue.expr +
                             ") else (" + elseValue.expr + "))",
                         "", eval);
  env[op.getResult(0)] = result;
  return true;
}

bool Compiler::compileBinary(Operation *op, BinKind kind, bool needsNonzero,
                             Location loc) {
  Value lhsValue = op->getOperand(0);
  Value rhsValue = op->getOperand(1);
  Term lhs, rhs;
  if (!termFor(lhsValue, &lhs) || !termFor(rhsValue, &rhs))
    return false;
  if (lhs.type->kind != TypeKind::Int || rhs.type->kind != TypeKind::Int)
    return fail(loc, "integer arithmetic on a non-integer value is not "
                     "modelled");

  std::string expr;
  switch (kind) {
  case BinKind::Add:
    expr = "(" + lhs.expr + ") + (" + rhs.expr + ")";
    break;
  case BinKind::Sub:
    expr = "(" + lhs.expr + ") - (" + rhs.expr + ")";
    break;
  case BinKind::Mul:
    expr = "(" + lhs.expr + ") * (" + rhs.expr + ")";
    break;
  case BinKind::Div:
    expr = "Int.ediv (" + lhs.expr + ") (" + rhs.expr + ")";
    st.usedEuclideanDivision = true;
    break;
  case BinKind::Rem:
    expr = "Int.emod (" + lhs.expr + ") (" + rhs.expr + ")";
    st.usedEuclideanDivision = true;
    break;
  }
  auto eval = std::make_shared<BinNode>(kind, lhs.eval, rhs.eval,
                                       sourceLocOf(loc), /*truncate=*/false);
  Term result = makeTerm(st.intType(), expr, "", eval);
  if (op->getNumResults() == 1)
    env[op->getResult(0)] = result;
  if (needsNonzero) {
    auto check = std::make_shared<NonzeroNode>(rhs.eval, sourceLocOf(loc));
    Term obligation = makeTerm(
        st.boolType(), "", "(" + rhs.expr + ") ≠ 0", check);
    addObligation(kind == BinKind::Div ? "division requires a nonzero divisor"
                                       : "remainder requires a nonzero divisor",
                  loc, obligation);
  }
  return true;
}

bool Compiler::compileMachineBinary(Operation *op, BinKind kind,
                                    bool needsNonzero, Location loc) {
  Value lhsValue = op->getOperand(0);
  Value rhsValue = op->getOperand(1);
  Term lhs, rhs;
  if (!termFor(lhsValue, &lhs) || !termFor(rhsValue, &rhs))
    return false;
  auto resultType = dyn_cast<IntegerType>(op->getResult(0).getType());
  if (!resultType || resultType.getWidth() < 2)
    return fail(loc, "machine arithmetic on a non-integer type is not modelled");

  unsigned width = resultType.getWidth();
  std::string expr;
  switch (kind) {
  case BinKind::Add:
    expr = "(" + lhs.expr + ") + (" + rhs.expr + ")";
    break;
  case BinKind::Sub:
    expr = "(" + lhs.expr + ") - (" + rhs.expr + ")";
    break;
  case BinKind::Mul:
    expr = "(" + lhs.expr + ") * (" + rhs.expr + ")";
    break;
  case BinKind::Div:
    expr = "Int.tdiv (" + lhs.expr + ") (" + rhs.expr + ")";
    break;
  case BinKind::Rem:
    expr = "Int.tmod (" + lhs.expr + ") (" + rhs.expr + ")";
    break;
  }
  auto eval = std::make_shared<BinNode>(kind, lhs.eval, rhs.eval,
                                       sourceLocOf(loc), /*truncate=*/true);
  auto machine = std::make_shared<LeanType>(LeanType{});
  machine->kind = TypeKind::MachineInt;
  machine->lean = "Int";
  machine->width = width;
  Term result = makeTerm(machine, expr, "", eval);
  if (op->getNumResults() == 1)
    env[op->getResult(0)] = result;

  if (needsNonzero) {
    auto check = std::make_shared<NonzeroNode>(rhs.eval, sourceLocOf(loc));
    addObligation("division requires a nonzero divisor", loc,
                  makeTerm(st.boolType(), "", "(" + rhs.expr + ") ≠ 0", check));
  }
  auto range = std::make_shared<RangeNode>(eval, machineLo(width),
                                           machineHi(width), sourceLocOf(loc));
  addObligation(
      "no signed " + std::to_string(width) + "-bit overflow in '" +
          opName(op).substr(opName(op).find('.') + 1) + "'",
      loc,
      makeTerm(st.boolType(), "",
               "vvInRange (" + int128ToString(machineLo(width)) + ") (" +
                   int128ToString(machineHi(width)) + ") (" + expr + ")",
               range));
  return true;
}

bool Compiler::inlineCall(Operation *call, FlatSymbolRefAttr callee,
                          ValueRange operands, ResultRange results,
                          Location loc) {
  func::FuncOp function = st.functions.lookup(callee.getValue());
  if (!function) {
    return fail(loc, "call to unknown function '" + callee.getValue().str() +
                         "' (translation gap)");
  }
  llvm::StringRef name = function.getSymName();
  if (llvm::is_contained(st.callStack, name.str()))
    return failCallee(loc, function,
                      "recursive call to '" + name.str() +
                          "' is not modelled (it requires an induction "
                          "proof)");
  if (function.isDeclaration())
    return failCallee(loc, function,
                      "the function is declared but has no body to inline");

  std::vector<Term> arguments;
  arguments.reserve(operands.size());
  for (Value operand : operands) {
    Term argument;
    if (!termFor(operand, &argument))
      return false;
    arguments.push_back(argument);
  }

  // ---- published summary ---------------------------------------------------
  // A hint names a function whose contract the core already accepted.  The
  // module's clauses are authoritative; the hint's text is only a label.  The
  // summary is used when every precondition follows from the path conditions
  // established so far; otherwise the call is inlined, which is also how a
  // premise is discharged.
  auto clauseText = [](Operation *op, StringRef attribute) {
    if (auto text = op->getAttrOfType<StringAttr>(attribute))
      return text.getValue().str();
    return std::string();
  };
  auto namesCallee = [&](StringRef hintFunction) {
    return hintFunction == name.str() ||
           name.ends_with(("_" + hintFunction).str());
  };
  const verification::TheoremHint *hint = nullptr;
  if (st.task && st.task->logic)
    for (const verification::TheoremHint &candidate : st.task->logic->theorems)
      if (namesCallee(candidate.function)) {
        hint = &candidate;
        break;
      }

  if (hint) {
    std::vector<std::string> ensureTexts, requireTexts;
    for (Block &block : function.getBody())
      for (Operation &op : block) {
        if (isa<EnsureOp>(op))
          ensureTexts.push_back(clauseText(&op, "vv.predicate"));
        else if (isa<RequireOp>(op))
          requireTexts.push_back(clauseText(&op, "vv.reason"));
      }
    std::string disagreement;
    if (!hint->postcondition.empty() &&
        std::find(ensureTexts.begin(), ensureTexts.end(),
                  hint->postcondition) == ensureTexts.end())
      disagreement = "postcondition '" + hint->postcondition +
                     "' is not a clause of the module's @" + name.str();
    else if (!hint->precondition.empty() &&
             std::find(requireTexts.begin(), requireTexts.end(),
                       hint->precondition) == requireTexts.end())
      disagreement = "precondition '" + hint->precondition +
                     "' is not a clause of the module's @" + name.str();
    if (!disagreement.empty()) {
      st.hintNotes.push_back(
          "ignored theorem hint " + hint->claimId + ": " + disagreement);
      hint = nullptr;
    }
  }

  if (hint) {
    // Compile the callee's clauses with the call's arguments, and its returned
    // value as a fresh parameter.  Anything internal to the body makes the
    // summary unusable (it is not a statement about parameters and result).
    detail::OpState scratch;
    scratch.module = st.module;
    scratch.functions = st.functions;
    Compiler sc(scratch, Mode::InlinedCallee);
    llvm::DenseSet<Operation *> needed;
    for (Block &block : function.getBody())
      for (Operation &op : block) {
        if (auto require = dyn_cast<RequireOp>(op))
          collectSlice(require.getCondition(), needed);
        else if (auto ensure = dyn_cast<EnsureOp>(op)) {
          if (ensure.getOn() != "return")
            continue;
          collectSlice(ensure.getCondition(), needed);
          // The result operand is bound to the fresh summary value; its
          // defining operation (the body) is exactly what the summary
          // replaces, so it must not enter the needed set.
        }
      }
    // The ensure's `result` operand is the value the clause observes as the
    // returned value.  If it is a parameter, the call's result is that
    // argument; the fresh parameter is only for an internal returned value.
    Value returnedValue;
    for (Block &block : function.getBody())
      for (Operation &op : block)
        if (auto ensure = dyn_cast<EnsureOp>(op))
          if (ensure.getOn() == "return" && !returnedValue)
            returnedValue = ensure.getResult();
    unsigned resultParameter = function.getNumArguments();
    for (auto [index, argument] : llvm::enumerate(function.getArguments()))
      if (argument == returnedValue)
        resultParameter = index;
    bool internalResult = returnedValue && resultParameter == function.getNumArguments();

    std::string freshName = "vv_res_" + std::to_string(st.freshValues.size());
    LeanTypePtr resultType;
    Term fresh;
    if (internalResult && function.getNumResults() == 1) {
      resultType = st.typeOf(function.getResultTypes()[0], loc);
      unsigned index = st.paramBase + st.freshValues.size();
      fresh = makeTerm(resultType, freshName, "", std::make_shared<VarNode>(index));
    }
    for (auto [index, argument] : llvm::enumerate(function.getArguments()))
      sc.env[argument] = arguments[index];
    if (fresh.type)
      sc.env[returnedValue] = fresh;
    // The summary replaces the body: the operation that defines the returned
    // value must not be compiled, or it would overwrite the fresh binding.
    if (internalResult)
      if (Operation *definition = returnedValue.getDefiningOp())
        needed.erase(definition);
    sc.slice = &needed;
    bool compiled = true;
    for (Block &block : function.getBody()) {
      for (Operation &op : block) {
        if (!needed.contains(&op) || sc.skipped(&op))
          continue;
        if (!sc.compileOp(&op)) {
          compiled = false;
          break;
        }
      }
      if (!compiled)
        break;
    }
    detail::mergeRecordDecls(st.recordDecls, scratch.recordDecls);
    if (!compiled || !scratch.gaps.empty()) {
      st.hintNotes.push_back("ignored theorem hint " + hint->claimId +
                             ": the module's clauses read values internal to @" +
                             name.str() + ", so they are not a summary of its "
                             "parameters and result");
    } else {
      // Premises: every require must follow from the path conditions.
      bool established = true;
      std::string missing;
      for (Block &block : function.getBody())
        for (Operation &op : block) {
          auto require = dyn_cast<RequireOp>(op);
          if (!require || require.getOnReject())
            continue;
          Term condition;
          if (!sc.termFor(require.getCondition(), &condition)) {
            established = false;
            continue;
          }
          std::string prop = propOf(condition);
          bool known = false;
          for (const Term &seen : st.established)
            if (propOf(seen) == prop)
              known = true;
          if (!known) {
            std::optional<bool> constant =
                condition.eval ? condition.eval->constantBool() : std::nullopt;
            known = constant && *constant;
          }
          if (!known) {
            established = false;
            missing = prop;
          }
        }
      if (established) {
        if (internalResult && fresh.type) {
          st.freshValues.push_back({fresh.type, freshName});
          env[results[0]] = fresh;
        } else if (resultParameter < arguments.size()) {
          env[results[0]] = arguments[resultParameter];
        }
        for (Block &block : function.getBody())
          for (Operation &op : block) {
            auto ensure = dyn_cast<EnsureOp>(op);
            if (!ensure || ensure.getOn() != "return")
              continue;
            Term condition;
            if (!sc.termFor(ensure.getCondition(), &condition))
              continue;
            st.summaryFacts.push_back(
                {condition, "postcondition of " + hint->claimId});
            st.established.push_back(condition);
          }
        st.usedTheorems.push_back(hint->claimId);
        return true;
      }
      st.hintNotes.push_back("ignored theorem hint " + hint->claimId +
                             ": its precondition is not established here (" +
                             (missing.empty() ? "it reads an internal value"
                                              : missing) +
                             "); the call is inlined instead");
    }
  }

  // The dependency slice of the callee: everything its returns and contract
  // clauses read, across all blocks.
  llvm::DenseSet<Operation *> calleeSlice;
  for (Block &block : function.getBody())
    for (Operation &op : block) {
      if (auto ret = dyn_cast<func::ReturnOp>(op))
        for (Value operand : ret.getOperands())
          collectSlice(operand, calleeSlice);
      else if (auto require = dyn_cast<RequireOp>(op))
        collectSlice(require.getCondition(), calleeSlice);
      else if (auto assume = dyn_cast<AssumeOp>(op))
        collectSlice(assume.getCondition(), calleeSlice);
      // Branch conditions and block-argument operands are part of the value
      // dependency of every path through the callee.
      if (op.hasTrait<OpTrait::IsTerminator>())
        for (Value operand : op.getOperands())
          collectSlice(operand, calleeSlice);
    }

  Compiler nested(st, Mode::InlinedCallee);
  nested.slice = &calleeSlice;
  Term returned;
  bool ok = nested.compileBody(function, arguments, &returned);
  if (!ok) {
    failed = true;
    return false;
  }
  st.inlinedFunctions.push_back(name.str());
  if (results.size() != 1)
    return failCallee(loc, function,
                      "a call returning " + std::to_string(results.size()) +
                          " values is not modelled (expected one)");
  env[results[0]] = returned;
  return true;
}

bool Compiler::compileOp(Operation *op) {
  Location loc = op->getLoc();

  if (auto constant = dyn_cast<IntConstantOp>(op)) {
    __int128 value = 0;
    if (!parseBigInt(constant.getValue(), value))
      return fail(loc, "integer literal '" + constant.getValue().str() +
                           "' is out of the modelled range");
    env[op->getResult(0)] = intConstant(value, loc);
    return true;
  }
  if (auto constant = dyn_cast<StringConstantOp>(op)) {
    std::string text = constant.getValue().str();
    st.stringLiterals.push_back(text);
    auto eval = std::make_shared<StringNode>(text);
    env[op->getResult(0)] = makeTerm(st.stringType(),
                                     escapeLeanString(text), "",
                                     eval);
    return true;
  }
  if (isa<AddOp>(op))
    return compileBinary(op, BinKind::Add, false, loc);
  if (isa<SubOp>(op))
    return compileBinary(op, BinKind::Sub, false, loc);
  if (isa<MulOp>(op))
    return compileBinary(op, BinKind::Mul, false, loc);
  if (isa<DivOp>(op))
    return compileBinary(op, BinKind::Div, true, loc);
  if (isa<RemOp>(op))
    return compileBinary(op, BinKind::Rem, true, loc);

  if (auto compare = dyn_cast<CmpOp>(op)) {
    Term lhs, rhs;
    if (!termFor(compare.getLhs(), &lhs) || !termFor(compare.getRhs(), &rhs))
      return false;
    llvm::StringRef predicate = compare.getPredicate();
    CmpKind kind;
    bool strings = false;
    if (predicate == "eq" || predicate == "ne") {
      kind = predicate == "eq" ? CmpKind::Eq : CmpKind::Ne;
      strings = lhs.type->kind == TypeKind::String;
      if (!strings && lhs.type->kind != TypeKind::Int &&
          lhs.type->kind != TypeKind::Bool &&
          lhs.type->kind != TypeKind::Record &&
          lhs.type->kind != TypeKind::MachineInt)
        return fail(loc, "equality on type '" + lhs.type->lean +
                             "' is not modelled");
    } else if (predicate == "slt" || predicate == "sle" ||
               predicate == "sgt" || predicate == "sge") {
      kind = predicate == "slt"   ? CmpKind::Lt
             : predicate == "sle" ? CmpKind::Le
             : predicate == "sgt" ? CmpKind::Gt
                                  : CmpKind::Ge;
      if (lhs.type->kind != TypeKind::Int &&
          lhs.type->kind != TypeKind::MachineInt)
        return fail(loc, "ordered comparison on type '" + lhs.type->lean +
                             "' is not modelled");
    } else {
      return fail(loc, "comparison predicate '" + predicate.str() +
                           "' is not modelled by the Lean backend");
    }
    Term result = comparison(lhs, rhs, kind, st.boolType(), loc);
    if (strings) {
      // The prop is a String equality; the evaluator already compares strings.
    }
    env[op->getResult(0)] = result;
    return true;
  }

  if (auto field = dyn_cast<FieldOp>(op)) {
    Term record;
    if (!termFor(field.getRecord(), &record))
      return false;
    auto recordType = dyn_cast<RecordType>(field.getRecord().getType());
    if (!recordType)
      return fail(loc, "field access on a non-record value");
    llvm::SmallVector<StringRef> names = getRecordFieldNames(recordType);
    auto structure = st.typeOf(recordType, loc);
    auto it = std::find(names.begin(), names.end(), field.getField());
    if (it == names.end())
      return fail(loc, "record has no field '" + field.getField().str() + "'");
    size_t index = it - names.begin();
    std::string expr = "(" + record.expr + ")." + structure->fieldLean[index];
    auto eval = std::make_shared<FieldNode>(record.eval,
                                            structure->fieldLean[index]);
    env[op->getResult(0)] =
        makeTerm(st.typeOf(field.getResult().getType(), loc), expr, "", eval);
    return true;
  }

  if (auto construct = dyn_cast<ConstructOp>(op)) {
    auto recordType = dyn_cast<RecordType>(construct.getResult().getType());
    if (!recordType)
      return fail(loc, "`vv.construct` with a non-record result");
    auto structure = st.typeOf(recordType, loc);
    llvm::SmallVector<StringRef> resultFields = getRecordFieldNames(recordType);
    mlir::ArrayAttr fieldsAttr = construct.getFields();
    std::vector<std::string> operandOrder;
    for (Attribute attribute : fieldsAttr)
      operandOrder.push_back(
          mlir::cast<StringAttr>(attribute).getValue().str());
    if (operandOrder.size() != construct.getValues().size())
      return fail(loc, "`vv.construct` field list does not match its operands");

    std::string expr = "({ ";
    auto record = std::make_shared<RecordNode>();
    for (auto [index, fieldName] : llvm::enumerate(structure->fieldSource)) {
      auto position = std::find(operandOrder.begin(), operandOrder.end(),
                                fieldName);
      if (position == operandOrder.end())
        return fail(loc, "`vv.construct` is missing field '" + fieldName + "'");
      size_t operandIndex = position - operandOrder.begin();
      Term value;
      if (!termFor(construct.getValues()[operandIndex], &value))
        return false;
      expr += structure->fieldLean[index] + " := (" + value.expr + "), ";
      record->fields.emplace_back(structure->fieldLean[index], value.eval);
    }
    expr += "} : " + structure->lean + ")";
    env[op->getResult(0)] =
        makeTerm(structure, expr, "", record);
    return true;
  }

  if (auto snapshot = dyn_cast<SnapshotOp>(op)) {
    Term value;
    if (!termFor(snapshot.getValue(), &value))
      return false;
    env[op->getResult(0)] = value;
    return true;
  }
  if (auto old = dyn_cast<OldOp>(op)) {
    Term value;
    if (!termFor(old.getSnapshot(), &value))
      return false;
    env[op->getResult(0)] = value;
    return true;
  }

  if (auto require = dyn_cast<RequireOp>(op)) {
    if (mode != Mode::InlinedCallee)
      return true; // the claim prefix and function bodies handle this clause
    Term condition;
    if (!termFor(require.getCondition(), &condition))
      return false;
    SourceLoc where = sourceLocOf(loc);
    std::string clauseText;
    if (auto text = op->getAttrOfType<StringAttr>("vv.reason"))
      clauseText = text.getValue().str();
    addObligation("call-site precondition declared at " + where.str() +
                      (clauseText.empty() ? std::string()
                                          : " (" + clauseText + ")"),
                  loc,
                  makeTerm(st.boolType(), "", propOf(condition), condition.eval));
    return true;
  }
  if (auto assume = dyn_cast<AssumeOp>(op)) {
    st.assumptions.push_back("assumed at " + sourceLocOf(loc).str() + ": " +
                             assume.getReason().str());
    return true;
  }
  if (isa<ObserveOp>(op) || isa<EnsureOp>(op))
    return true;
  if (auto trust = dyn_cast<TrustScopeOp>(op)) {
    ::veryveri::verification::TrustedScope entry;
    entry.location = sourceLocOf(loc).str();
    entry.reason = trust.getReason().str();
    entry.auditStatus = trust.getAuditStatus().str();
    if (auto digest = trust.getAuditDigest())
      entry.digest = digest->str();
    // `vv.trust_scope` carries one developer text (`reason`): it is both the
    // contract that was vouched for and the reason the scope exists, so the two
    // protocol fields hold the same words until the op grows a separate
    // contract attribute.  The analysis only reads the audit state and digest.
    entry.contract = trust.getContract().str();
    st.trustedScopes.push_back(std::move(entry));
    return true;
  }

  if (auto call = dyn_cast<CallOp>(op))
    return inlineCall(op, call.getCalleeAttr(), call.getOperands(),
                      call.getResults(), loc);
  if (auto call = dyn_cast<func::CallOp>(op))
    return inlineCall(op, call.getCalleeAttr(), call.getOperands(),
                      call.getResults(), loc);

  if (auto opaque = dyn_cast<OpaqueCallOp>(op))
    return fail(loc, "call to unmodelled symbol '" + opaque.getSymbol().str() +
                         "' (no translation; the effect is unknown)");
  if (auto unsupported = dyn_cast<UnsupportedOp>(op))
    return fail(loc, "source construct outside the analysed slice: \"" +
                         unsupported.getWhat().str() + "\"");
  if (auto fold = dyn_cast<FoldOp>(op)) {
    Term sequence, init;
    if (!termFor(fold.getSequence(), &sequence) || !termFor(fold.getInit(), &init))
      return false;
    // A fold over a literally empty sequence is its initial value: the body
    // never runs, so it is not compiled and cannot contribute a gap or a path.
    if (sequence.eval && sequence.eval->isClosed()) {
      ConcreteValue items = sequence.eval->run();
      if (items.defined && items.kind == ConcreteValue::Kind::Seq &&
          items.elements.empty()) {
        env[op->getResult(0)] =
            makeTerm(st.typeOf(fold.getResult().getType(), loc), init.expr, "",
                     init.eval);
        return true;
      }
    }
    if (!fold.getBody().hasOneBlock())
      return fail(loc, "`vv.fold` body with several blocks is not modelled");
    Block &body = fold.getBody().front();
    if (body.getNumArguments() != 2)
      return fail(loc, "`vv.fold` body must take an element and an accumulator");
    unsigned id = st.foldCounter++;
    std::string elementName = "vv_el_" + std::to_string(id);
    std::string accName = "vv_acc_" + std::to_string(id);
    auto elementCell = std::make_shared<ConcreteValue>();
    auto accCell = std::make_shared<ConcreteValue>();
    LeanTypePtr elementType = st.typeOf(body.getArgument(0).getType(), loc);
    LeanTypePtr accType = st.typeOf(body.getArgument(1).getType(), loc);
    env[body.getArgument(0)] = makeTerm(elementType, elementName, "", std::make_shared<CellNode>(elementCell));
    env[body.getArgument(1)] = makeTerm(accType, accName, "", std::make_shared<CellNode>(accCell));
    size_t obligationsBefore = st.obligations.size();
    Term next;
    bool yielded = false;
    for (Operation &nested : body) {
      if (auto yield = dyn_cast<YieldOp>(nested)) {
        if (yield.getNumOperands() != 1)
          return fail(nested.getLoc(), "`vv.yield` of several values is not modelled (expected one accumulator)");
        if (!termFor(yield.getOperand(0), &next))
          return false;
        yielded = true;
        break;
      }
      if (nested.hasTrait<OpTrait::IsTerminator>())
        return fail(nested.getLoc(), "nested terminator '" + opName(&nested) + "' in a fold body is not modelled");
      if (skipped(&nested))
        continue;
      if (!compileOp(&nested))
        return false;
    }
    if (!yielded)
      return fail(loc, "`vv.fold` body without `vv.yield`");
    if (st.obligations.size() != obligationsBefore)
      return fail(loc, "a definedness obligation inside a `vv.fold` body is not modelled (it would depend on the element and accumulator)");
    if (!next.type || next.type->lean != accType->lean)
      return fail(loc, "`vv.fold` body yields a value of a different type than its accumulator");
    auto node = std::make_shared<FoldNode>();
    node->sequence = sequence.eval;
    node->init = init.eval;
    node->body = next.eval;
    node->elementCell = elementCell;
    node->accCell = accCell;
    std::string expr = "(List.foldl (fun (" + accName + " : " + accType->lean + ") (" + elementName + " : " + elementType->lean + ") => " + next.expr + ") (" + init.expr + ") (" + sequence.expr + "))";
    FoldSite site;
    if (auto binderAttr = op->getAttrOfType<StringAttr>("binder"))
      site.binder = binderAttr.getValue().str();
    site.accName = accName;
    site.elementName = elementName;
    site.accType = accType->lean;
    site.elementType = elementType->lean;
    site.expr = expr;
    site.initExpr = init.expr;
    site.seqExpr = sequence.expr;
    site.bodyExpr = next.expr;
    site.loc = sourceLocOf(loc);
    st.foldSites.push_back(std::move(site));
    env[op->getResult(0)] = makeTerm(st.typeOf(fold.getResult().getType(), loc), expr, "", node);
    return true;
  }
  if (auto empty = dyn_cast<SeqEmptyOp>(op)) {
    LeanTypePtr type = st.typeOf(empty.getResult().getType(), loc);
    env[op->getResult(0)] = makeTerm(type, "([] : " + type->lean + ")", "",
                                     std::make_shared<SeqEmptyNode>());
    return true;
  }
  if (auto append = dyn_cast<SeqAppendOp>(op)) {
    Term sequence, element;
    if (!termFor(append.getSequence(), &sequence) ||
        !termFor(append.getElement(), &element))
      return false;
    env[op->getResult(0)] = makeTerm(
        sequence.type, "((" + sequence.expr + ") ++ [" + element.expr + "])", "",
        std::make_shared<SeqAppendNode>(sequence.eval, element.eval));
    return true;
  }
  if (auto length = dyn_cast<LenOp>(op)) {
    if (isa<SeqType>(length.getValue().getType())) {
      Term sequence;
      if (!termFor(length.getValue(), &sequence))
        return false;
      env[op->getResult(0)] =
          makeTerm(st.intType(), "(((" + sequence.expr + ").length : Nat) : Int)",
                   "", std::make_shared<SeqLenNode>(sequence.eval));
      return true;
    }
  }
  if (auto index = dyn_cast<IndexOp>(op)) {
    if (isa<SeqType>(index.getContainer().getType())) {
      Term sequence, position;
      if (!termFor(index.getContainer(), &sequence) ||
          !termFor(index.getIndex(), &position))
        return false;
      LeanTypePtr elementType = st.typeOf(index.getResult().getType(), loc);
      // In-bounds definedness obligation, like the nonzero-divisor obligation:
      // it is a condition of the claim, not a caller contract.
      Term zero = intConstant(0, loc);
      Term length = makeTerm(
          st.intType(), "((" + sequence.expr + ").length : Int)", "",
          std::make_shared<SeqLenNode>(sequence.eval));
      Term lower = comparison(zero, position, CmpKind::Le, st.boolType(), loc);
      Term upper = comparison(position, length, CmpKind::Lt, st.boolType(), loc);
      Term both = makeTerm(st.boolType(), "",
                           "(" + propOf(lower) + ") ∧ (" + propOf(upper) + ")",
                           std::make_shared<LogicNode>(true, lower.eval, upper.eval));
      std::string indexText = "the index is within the sequence bounds";
      if (position.eval && position.eval->isClosed()) {
        std::optional<__int128> value = position.eval->constantInt();
        std::optional<__int128> end = length.eval->constantInt();
        if (value) {
          indexText = "index " + int128ToString(*value) + " is in bounds";
          if (end)
            indexText += " [0, " + int128ToString(*end) + ")";
        }
      }
      addObligation(indexText, loc, both);
      env[op->getResult(0)] = makeTerm(
          elementType,
          "((" + sequence.expr + ").getD (Int.toNat (" + position.expr + ")) (" +
              defaultLiteral(*elementType) + "))",
          "",
          std::make_shared<IndexNode>(sequence.eval, position.eval,
                                      sourceLocOf(loc)));
      return true;
    }
  }

  if (auto any = dyn_cast<AnyOp>(op)) {
    Term sequence;
    if (!termFor(any.getSequence(), &sequence))
      return false;
    // Any over a literally empty sequence is false: the body never runs, so it
    // is not compiled and a branch on the result folds.
    if (sequence.eval && sequence.eval->isClosed()) {
      ConcreteValue items = sequence.eval->run();
      if (items.defined && items.kind == ConcreteValue::Kind::Seq &&
          items.elements.empty()) {
        env[op->getResult(0)] = makeTerm(st.boolType(), "(false)", "",
                                         std::make_shared<BoolNode>(false));
        return true;
      }
    }
    if (!any.getBody().hasOneBlock())
      return fail(loc, "`vv.any` body with several blocks is not modelled");
    Block &body = any.getBody().front();
    if (body.getNumArguments() != 1)
      return fail(loc, "`vv.any` body must take one element");
    // The binder is named by nesting depth, not by a global counter, so two
    // `vv.any` with the same body over the same sequence render identically and
    // the complement test sees them as the same atom.
    unsigned id = st.binderDepth;
    struct DepthGuard {
      unsigned &d;
      explicit DepthGuard(unsigned &d) : d(d) { ++d; }
      ~DepthGuard() { --d; }
    } depthGuard(st.binderDepth);
    std::string elementName = "vv_a_" + std::to_string(id);
    auto elementCell = std::make_shared<ConcreteValue>();
    LeanTypePtr elementType = st.typeOf(body.getArgument(0).getType(), loc);
    env[body.getArgument(0)] = makeTerm(elementType, elementName, "",
                                        std::make_shared<CellNode>(elementCell));
    size_t obligationsBefore = st.obligations.size();
    Term next;
    bool yielded = false;
    for (Operation &nested : body) {
      if (auto yield = dyn_cast<YieldOp>(nested)) {
        if (yield.getNumOperands() != 1)
          return fail(nested.getLoc(), "`vv.yield` of several values is not modelled (expected one boolean)");
        if (!termFor(yield.getOperand(0), &next))
          return false;
        yielded = true;
        break;
      }
      if (nested.hasTrait<OpTrait::IsTerminator>())
        return fail(nested.getLoc(), "nested terminator '" + opName(&nested) + "' in a `vv.any` body is not modelled");
      if (skipped(&nested))
        continue;
      if (!compileOp(&nested))
        return false;
    }
    if (!yielded)
      return fail(loc, "`vv.any` body without `vv.yield`");
    if (st.obligations.size() != obligationsBefore)
      return fail(loc, "a definedness obligation inside a `vv.any` body is not modelled (it would depend on the element)");
    auto node = std::make_shared<QuantifyNode>();
    node->sequence = sequence.eval;
    node->body = next.eval;
    node->elementCell = elementCell;
    node->isAll = false;
    env[op->getResult(0)] = makeTerm(
        st.boolType(),
        "((" + sequence.expr + ").any (fun (" + elementName + " : " + elementType->lean + ") => " + next.expr + "))",
        "", node);
    return true;
  }

  if (auto quantify = dyn_cast<QuantifyOp>(op)) {
    if (isa<SeqType>(quantify.getSequence().getType())) {
      Term sequence;
      if (!termFor(quantify.getSequence(), &sequence))
        return false;
      if (!quantify.getBody().hasOneBlock())
        return fail(loc, "`vv.quantify` body with several blocks is not modelled");
      Block &body = quantify.getBody().front();
      if (body.getNumArguments() != 1)
        return fail(loc, "`vv.quantify` body must take one element");
      std::string kind = quantify.getKind().str();
      if (kind != "all" && kind != "any")
        return fail(loc, "`vv.quantify` kind '" + kind +
                             "' is not modelled (expected all or any)");
      unsigned id = st.quantifyCounter++;
      std::string elementName = "vv_q_" + std::to_string(id);
      auto elementCell = std::make_shared<ConcreteValue>();
      LeanTypePtr elementType = st.typeOf(body.getArgument(0).getType(), loc);
      env[body.getArgument(0)] = makeTerm(
          elementType, elementName, "",
          std::make_shared<CellNode>(elementCell));
      size_t obligationsBefore = st.obligations.size();
      Term next;
      bool yielded = false;
      for (Operation &nested : body) {
        if (auto yield = dyn_cast<YieldOp>(nested)) {
          if (yield.getNumOperands() != 1)
            return fail(nested.getLoc(),
                        "`vv.yield` of several values is not modelled (expected one boolean)");
          if (!termFor(yield.getOperand(0), &next))
            return false;
          yielded = true;
          break;
        }
        if (nested.hasTrait<OpTrait::IsTerminator>())
          return fail(nested.getLoc(), "nested terminator '" + opName(&nested) +
                                           "' in a `vv.quantify` body is not modelled");
        if (skipped(&nested))
          continue;
        if (!compileOp(&nested))
          return false;
      }
      if (!yielded)
        return fail(loc, "`vv.quantify` body without `vv.yield`");
      if (st.obligations.size() != obligationsBefore)
        return fail(loc, "a definedness obligation inside a `vv.quantify` body is not modelled (it would depend on the element)");
      auto node = std::make_shared<QuantifyNode>();
      node->sequence = sequence.eval;
      node->body = next.eval;
      node->elementCell = elementCell;
      node->isAll = kind == "all";
      env[op->getResult(0)] = makeTerm(
          st.boolType(),
          "((" + sequence.expr + ")." + kind + " (fun (" + elementName +
              " : " + elementType->lean + ") => " + next.expr + "))",
          "", node);
      return true;
    }
  }

  if (auto range = dyn_cast<RangeOp>(op)) {
    Term lowerBound, upperBound;
    if (!termFor(range.getLower(), &lowerBound) ||
        !termFor(range.getUpper(), &upperBound))
      return false;
    // The half-open range needs 0 ≤ lo ≤ hi; the bound is an obligation.
    Term zero = intConstant(0, loc);
    Term lowerOk =
        comparison(zero, lowerBound, CmpKind::Le, st.boolType(), loc);
    Term upperOk =
        comparison(lowerBound, upperBound, CmpKind::Le, st.boolType(), loc);
    Term both = makeTerm(st.boolType(), "",
                         "(" + propOf(lowerOk) + ") ∧ (" + propOf(upperOk) + ")",
                         std::make_shared<LogicNode>(true, lowerOk.eval, upperOk.eval));
    addObligation("the range bounds satisfy 0 ≤ lo ≤ hi", loc, both);
    bool closed = lowerBound.eval && lowerBound.eval->isClosed() &&
                  upperBound.eval && upperBound.eval->isClosed();
    if (!closed)
      return fail(loc, "symbolic range is not modelled: the half-open range "
                       "would need an induction over an unknown length (the "
                       "bounds 0 ≤ lo ≤ hi are reported as an obligation)");
    std::optional<__int128> lo = lowerBound.eval->constantInt();
    std::optional<__int128> hi = upperBound.eval->constantInt();
    if (!lo || !hi)
      return fail(loc, "range bounds are not modelled");
    if (*hi - *lo > 64)
      return fail(loc, "range with more than 64 elements is not expanded");
    LeanTypePtr elementType = st.intType();
    auto literal = std::make_shared<SeqLitNode>();
    std::string expr = "([";
    for (__int128 value = *lo; value < *hi; ++value) {
      if (!literal->elements.empty())
        expr += ", ";
      ConcreteValue element;
      element.kind = ConcreteValue::Kind::Int;
      element.i = value;
      literal->elements.push_back(element);
      expr += "(" + int128ToString(value) + ")";
    }
    expr += "] : " + st.typeOf(range.getResult().getType(), loc)->lean + ")";
    env[op->getResult(0)] =
        makeTerm(st.typeOf(range.getResult().getType(), loc), expr, "", literal);
    return true;
  }

  if (isa<LenOp>(op) || isa<IndexOp>(op) || isa<RangeOp>(op) ||
      isa<QuantifyOp>(op))
    return fail(loc, "container operation '" + opName(op) +
                         "' is not modelled by the Lean backend (only sequences "
                         "are translated)");

  if (auto ifOp = dyn_cast<scf::IfOp>(op))
    return compileIf(ifOp);

  if (auto constant = dyn_cast<arith::ConstantOp>(op)) {
    if (auto integer = dyn_cast<IntegerAttr>(constant.getValue())) {
      auto integerType = mlir::cast<IntegerType>(integer.getType());
      if (integerType.getWidth() == 1) {
        auto eval = std::make_shared<BoolNode>(!integer.getValue().isZero());
        env[op->getResult(0)] = makeTerm(
            st.boolType(), integer.getValue().isZero() ? "false" : "true", "",
            eval);
        return true;
      }
      llvm::SmallString<40> text;
      integer.getValue().toString(text, 10, /*signed=*/true);
      __int128 value = 0;
      if (!parseBigInt(text, value))
        return fail(loc, "machine integer literal is out of the modelled range");
      auto eval = std::make_shared<IntNode>(value);
      auto machine = std::make_shared<LeanType>(LeanType{});
      machine->kind = TypeKind::MachineInt;
      machine->lean = "Int";
      machine->width = integerType.getWidth();
      env[op->getResult(0)] =
          makeTerm(machine, "(" + int128ToString(value) + " : Int)", "", eval);
      return true;
    }
    return fail(loc, "`arith.constant` of a non-integer value is not modelled");
  }

  if (isa<arith::AddIOp>(op))
    return compileMachineBinary(op, BinKind::Add, false, loc);
  if (isa<arith::SubIOp>(op))
    return compileMachineBinary(op, BinKind::Sub, false, loc);
  if (isa<arith::MulIOp>(op))
    return compileMachineBinary(op, BinKind::Mul, false, loc);
  if (isa<arith::DivSIOp>(op))
    return compileMachineBinary(op, BinKind::Div, true, loc);
  if (isa<arith::RemSIOp>(op))
    return compileMachineBinary(op, BinKind::Rem, true, loc);

  if (auto compare = dyn_cast<arith::CmpIOp>(op)) {
    Term lhs, rhs;
    if (!termFor(compare.getLhs(), &lhs) || !termFor(compare.getRhs(), &rhs))
      return false;
    CmpKind kind;
    switch (compare.getPredicate()) {
    case arith::CmpIPredicate::eq: kind = CmpKind::Eq; break;
    case arith::CmpIPredicate::ne: kind = CmpKind::Ne; break;
    case arith::CmpIPredicate::slt: kind = CmpKind::Lt; break;
    case arith::CmpIPredicate::sle: kind = CmpKind::Le; break;
    case arith::CmpIPredicate::sgt: kind = CmpKind::Gt; break;
    case arith::CmpIPredicate::sge: kind = CmpKind::Ge; break;
    default:
      return fail(loc, std::string("unsigned comparison '") +
                           arith::stringifyCmpIPredicate(compare.getPredicate())
                               .str() +
                           "' is not modelled (use a signed comparison)");
    }
    env[op->getResult(0)] =
        comparison(lhs, rhs, kind, st.boolType(), loc);
    return true;
  }

  if (auto select = dyn_cast<arith::SelectOp>(op)) {
    Term condition, thenValue, elseValue;
    if (!termFor(select.getCondition(), &condition) ||
        !termFor(select.getTrueValue(), &thenValue) ||
        !termFor(select.getFalseValue(), &elseValue))
      return false;
    if (thenValue.type->lean != elseValue.type->lean)
      return fail(loc, "`arith.select` branches have different types");
    std::string condExpr = !condition.prop.empty()
                               ? "(" + condition.prop + ")"
                               : "(" + condition.expr + " = true)";
    auto eval = std::make_shared<IteNode>(condition.eval, thenValue.eval,
                                          elseValue.eval);
    env[op->getResult(0)] = makeTerm(
        thenValue.type,
        "(if " + condExpr + " then (" + thenValue.expr + ") else (" +
            elseValue.expr + "))",
        "", eval);
    return true;
  }

  if (isa<arith::AndIOp>(op) || isa<arith::OrIOp>(op) ||
      isa<arith::XOrIOp>(op)) {
    Term lhs, rhs;
    if (!termFor(op->getOperand(0), &lhs) || !termFor(op->getOperand(1), &rhs))
      return false;
    if (isa<arith::XOrIOp>(op)) {
      // `x xor true` is the complement of x and `x xor false` is x.  Compiling
      // them that way gives the result the same proposition the branch edges
      // use (`¬ (P)`), so an entry clause stated as a complement is recognised
      // as the negation of the atom it complements.
      auto constantOf = [](const Term &t) -> std::optional<bool> {
        return t.eval ? t.eval->constantBool() : std::nullopt;
      };
      if (std::optional<bool> r = constantOf(rhs)) {
        env[op->getResult(0)] = *r ? negate(lhs) : lhs;
        return true;
      }
      if (std::optional<bool> l = constantOf(lhs)) {
        env[op->getResult(0)] = *l ? negate(rhs) : rhs;
        return true;
      }
      auto eval = std::make_shared<XorNode>(lhs.eval, rhs.eval);
      env[op->getResult(0)] = makeTerm(
          st.boolType(),
          "(Bool.xor (" + lhs.expr + ") (" + rhs.expr + "))", "", eval);
      return true;
    }
    bool isAnd = isa<arith::AndIOp>(op);
    std::string prop = isAnd
                           ? "(" + propOf(lhs) + ") ∧ (" + propOf(rhs) + ")"
                           : "(" + propOf(lhs) + ") ∨ (" + propOf(rhs) + ")";
    std::string expr = isAnd ? "(" + lhs.expr + " && " + rhs.expr + ")"
                             : "(" + lhs.expr + " || " + rhs.expr + ")";
    auto eval = std::make_shared<LogicNode>(isAnd, lhs.eval, rhs.eval);
    env[op->getResult(0)] = makeTerm(st.boolType(), expr, prop, eval);
    return true;
  }

  if (isa<arith::ExtSIOp>(op) || isa<arith::TruncIOp>(op)) {
    Term value;
    if (!termFor(op->getOperand(0), &value))
      return false;
    auto resultType = dyn_cast<IntegerType>(op->getResult(0).getType());
    if (!resultType)
      return fail(loc, "integer conversion with a non-integer result");
    unsigned width = resultType.getWidth();
    auto machine = std::make_shared<LeanType>(LeanType{});
    machine->kind = TypeKind::MachineInt;
    machine->lean = "Int";
    machine->width = width;
    auto eval = std::make_shared<RangeNode>(value.eval, machineLo(width),
                                            machineHi(width), sourceLocOf(loc));
    Term result = makeTerm(machine, value.expr, "", value.eval);
    env[op->getResult(0)] = result;
    addObligation("value stays inside " + std::to_string(width) + " bits after '" +
                      opName(op) + "'",
                  loc,
                  makeTerm(st.boolType(), "",
                           "vvInRange (" + int128ToString(machineLo(width)) +
                               ") (" + int128ToString(machineHi(width)) + ") (" +
                               value.expr + ")",
                           eval));
    return true;
  }

  return fail(loc, "operation '" + opName(op) +
                       "' is not modelled by the Lean backend (translation "
                       "gap)");
}

} // namespace

//===----------------------------------------------------------------------===//
// Model state used by the concrete search
//===----------------------------------------------------------------------===//

struct ParamRange {
  bool hasRange = false;
  __int128 lo = 0;
  __int128 hi = 0;
};

struct ModelState {
  std::vector<Term> conditions;
  std::vector<Term> obligations;
  std::vector<SourceLoc> obligationLocs;
  std::vector<std::string> obligationDescriptions;
  std::vector<ParamRange> paramRanges;
  Term claim;
  std::vector<__int128> intLiterals;
  std::vector<std::string> stringLiterals;
};

} // namespace detail

//===----------------------------------------------------------------------===//
// Building the model for a task
//===----------------------------------------------------------------------===//

namespace detail {

struct Observation {
  EnsureOp op;
  func::FuncOp function;
};

/// True when `where` falls inside the task origin's source range.
bool matchesOrigin(const SourceLoc &where,
                   const verification::SourceRange &origin) {
  if (where.line == 0 || origin.startLine == 0)
    return false;
  if (!origin.file.empty() && !where.file.empty() &&
      origin.file != where.file &&
      llvm::sys::path::filename(origin.file) !=
          llvm::sys::path::filename(where.file))
    return false;
  uint32_t endLine = origin.endLine ? origin.endLine : origin.startLine;
  if (where.line < origin.startLine || where.line > endLine)
    return false;
  if (where.line == origin.startLine && origin.startColumn != 0 &&
      where.column != 0 && where.column != origin.startColumn)
    return false;
  return true;
}

std::optional<Observation> findObservation(ModuleOp module,
                                           const Task &task) {
  // The observation point is identified by its source location.  A task that
  // names a location the module does not contain is a wiring error: guessing a
  // different `vv.ensure` would attach evidence to the wrong clause.
  std::vector<Observation> byLocation;
  std::vector<Observation> byLine;
  module.walk([&](EnsureOp ensure) {
    auto function = ensure->getParentOfType<func::FuncOp>();
    if (!function)
      return;
    SourceLoc where = sourceLocOf(ensure.getLoc());
    if (matchesOrigin(where, task.header.origin))
      byLocation.push_back({ensure, function});
    // Relaxed match: same file and line, any column.  Used only when the
    // column does not match exactly and the result is unambiguous.
    verification::SourceRange relaxed = task.header.origin;
    relaxed.startColumn = 0;
    if (matchesOrigin(where, relaxed))
      byLine.push_back({ensure, function});
  });
  if (byLocation.empty() && byLine.size() == 1)
    byLocation = byLine;
  if (!byLocation.empty()) {
    // Prefer the one inside the requested function when both agree.
    std::string requestedText =
        task.logic ? task.logic->function : std::string();
    llvm::StringRef requested = requestedText;
    for (Observation candidate : byLocation) {
      func::FuncOp candidateFunction = candidate.function;
      if (!requested.empty() &&
          (candidateFunction.getSymName() == requested ||
           requested.ends_with(candidateFunction.getSymName())))
        return candidate;
    }
    return byLocation.front();
  }
  return std::nullopt;
}

/// A clause reference in a task: `require@42`, `require@42:7`, `ensure@42:7`.
/// The column is optional; when present it is matched exactly.
struct ClauseRef {
  uint32_t line = 0;
  uint32_t column = 0;
  bool hasColumn = false;
};

std::optional<ClauseRef> referencedClause(llvm::StringRef text) {
  size_t at = text.find('@');
  if (at == llvm::StringRef::npos)
    return std::nullopt;
  llvm::StringRef rest = text.drop_front(at + 1);
  size_t digits = 0;
  while (digits < rest.size() && llvm::isDigit(rest[digits]))
    ++digits;
  if (digits == 0)
    return std::nullopt;
  ClauseRef reference;
  if (rest.take_front(digits).getAsInteger(10, reference.line))
    return std::nullopt;
  if (digits < rest.size() && rest[digits] == ':') {
    size_t columnDigits = digits + 1;
    size_t end = columnDigits;
    while (end < rest.size() && llvm::isDigit(rest[end]))
      ++end;
    if (end > columnDigits &&
        !rest.slice(columnDigits, end).getAsInteger(10, reference.column)) {
      reference.hasColumn = true;
    }
  }
  return reference;
}

Operation *findClause(func::FuncOp function, const ClauseRef &reference,
                      bool require) {
  Operation *exact = nullptr;
  std::vector<Operation *> byLine;
  function.walk([&](Operation *op) {
    bool matches = require ? isa<RequireOp>(op) : isa<AssumeOp>(op);
    if (!matches)
      return;
    SourceLoc where = sourceLocOf(op->getLoc());
    if (where.line != reference.line)
      return;
    byLine.push_back(op);
    if (reference.hasColumn && where.column == reference.column)
      exact = op;
  });
  if (exact)
    return exact;
  // Without an exact column match the line must still identify one clause.
  if (byLine.size() == 1)
    return byLine.front();
  return nullptr;
}

} // namespace detail

llvm::Expected<ClaimModel> buildClaimModel(ModuleOp module, const Task &task,
                                           llvm::StringRef modulePath,
                                           llvm::StringRef moduleText,
                                           const std::vector<unsigned> *script,
                                           PathTrace *trace) {
  ClaimModel model;
  model.claimId = task.header.claimId;
  model.state = std::make_shared<detail::ModelState>();

  if (!task.logic)
    return llvm::createStringError(llvm::inconvertibleErrorCode(),
                                   "task has no logic payload");

  detail::OpState state;
  state.module = module;
  state.script = script;
  state.trace = trace;
  state.task = &task;
  module.walk([&](func::FuncOp function) {
    state.functions[function.getSymName()] = function;
  });

  std::optional<detail::Observation> observation =
      detail::findObservation(module, task);
  if (!observation)
    return llvm::createStringError(
        llvm::inconvertibleErrorCode(),
        "no `vv.ensure` in the module matches the task origin " +
            task.header.origin.file + ":" +
            std::to_string(task.header.origin.startLine) + ":" +
            std::to_string(task.header.origin.startColumn));

  EnsureOp ensure = observation->op;
  func::FuncOp function = observation->function;
  model.function = function.getSymName().str();
  model.observation = detail::sourceLocOf(ensure.getLoc());
  model.observationNote =
      "vv.ensure at " + model.observation.str() + " in @" + model.function;
  model.scope = "logic slice at " + model.observation.str() + " (function @" +
                model.function + ")";

  const bool rejectExit = task.header.exit == ExitKind::Reject;
  if (task.header.exit == ExitKind::Exit) {
    state.gap(ensure.getLoc(),
              "observation on exit 'exit' spans normal returns and rejections; the Lean backend checks each exit kind separately and does not model a clause that must hold on every exit (split it into an `on = 'return'` clause and an `on = 'reject'` clause)");
  }
  model.rejection = rejectExit;

  // Build the parameter list and the Lean binder names.
  Block &entry = function.getBody().front();
  std::vector<std::string> paramNames;
  for (auto [index, argument] : llvm::enumerate(entry.getArguments())) {
    Param parameter;
    parameter.name = "x" + std::to_string(index);
    parameter.type = state.typeOf(argument.getType(), argument.getLoc());
    detail::ParamRange range;
    if (parameter.type->kind == TypeKind::MachineInt) {
      range.hasRange = true;
      range.lo = detail::machineLo(parameter.type->width);
      range.hi = detail::machineHi(parameter.type->width);
      parameter.bounds.push_back("(" + detail::int128ToString(range.lo) +
                                 " ≤ " + parameter.name + ")");
      parameter.bounds.push_back("(" + parameter.name + " ≤ " +
                                 detail::int128ToString(range.hi) + ")");
      model.scope += "; " + parameter.name + " : " +
                     std::to_string(parameter.type->width) +
                     "-bit machine integer";
    } else {
      model.scope += "; " + parameter.name + " : " + parameter.type->lean;
    }
    model.params.push_back(std::move(parameter));
    model.state->paramRanges.push_back(range);
    paramNames.push_back(model.params.back().name);
  }

  model.claimName = "vv_claim_" +
                    detail::sanitizeIdent(function.getSymName(), "function");
  std::string paramDecls;
  for (const Param &parameter : model.params)
    paramDecls += "(" + parameter.name + " : " + parameter.type->lean + ") ";
  state.paramDecls = paramDecls;
  state.paramArgs = llvm::join(paramNames, " ");

  // The task's `predicate` must identify this observation point.  A free-form
  // predicate expression cannot be substituted silently: proving the ensure's
  // condition instead of the requested predicate would attach evidence to the
  // wrong claim.
  if (task.logic && !task.logic->predicate.empty()) {
    llvm::StringRef predicate = task.logic->predicate;
    std::optional<detail::ClauseRef> reference =
        detail::referencedClause(predicate);
    bool isEnsureReference = predicate.starts_with("ensure@");
    if (!isEnsureReference) {
      state.gap(ensure.getLoc(),
                "predicate '" + predicate.str() +
                    "' is not an `ensure@<line>` reference; the Lean backend "
                    "does not translate free-form predicate expressions and "
                    "will not substitute a different predicate");
    } else if (reference && model.observation.line != 0 &&
               (reference->line != model.observation.line ||
                (reference->hasColumn && model.observation.column != 0 &&
                 reference->column != model.observation.column))) {
      state.gap(ensure.getLoc(),
                "predicate reference '" + predicate.str() +
                    "' names a different observation point than the task origin (" +
                    model.observation.str() + ")");
    }
  }

  state.paramBase = model.params.size();

  // Compile the execution prefix, collecting entry conditions and the claim.
  detail::Compiler compiler(state, detail::Compiler::Mode::ClaimPrefix);
  for (auto [index, argument] : llvm::enumerate(entry.getArguments())) {
    auto node = std::make_shared<detail::VarNode>(index);
    detail::Term term = detail::makeTerm(model.params[index].type,
                                         model.params[index].name, "", node);
    compiler.env[argument] = term;
  }

  bool explicitConditions = task.logic && !task.logic->entryConditions.empty();
  std::vector<std::string> explicitTexts;
  if (explicitConditions)
    explicitTexts = task.logic->entryConditions;

  // The observation point may sit inside nested `scf.if` regions.  The
  // enclosing conditions from the outermost to the innermost define the path
  // that reaches it; each one (or its negation) is a hypothesis of the claim.
  std::vector<Operation *> regionPath;
  for (Operation *parent = ensure->getParentOp();
       parent && parent != function.getOperation();
       parent = parent->getParentOp()) {
    if (isa<scf::IfOp>(parent)) {
      regionPath.push_back(parent);
    } else if (parent->getNumRegions() > 0) {
      state.gap(ensure.getLoc(),
                "observation point inside '" + detail::opName(parent) +
                    "' is not modelled (only `scf.if` and control-flow blocks "
                    "carry a path condition today)");
      break;
    }
  }
  std::reverse(regionPath.begin(), regionPath.end());

  // The dependency slice: only operations the observed predicate, its result
  // and the path conditions actually depend on are translated.
  llvm::DenseSet<Operation *> claimSlice;
  detail::collectSlice(ensure.getCondition(), claimSlice);
  if (auto result = ensure.getResult())
    detail::collectSlice(result, claimSlice);
  for (Operation *ancestor : regionPath)
    if (auto ifOp = dyn_cast<scf::IfOp>(ancestor))
      detail::collectSlice(ifOp.getCondition(), claimSlice);
  function.walk([&](Operation *op) {
    if (auto require = dyn_cast<RequireOp>(op))
      detail::collectSlice(require.getCondition(), claimSlice);
    else if (auto assume = dyn_cast<AssumeOp>(op))
      detail::collectSlice(assume.getCondition(), claimSlice);
    else if (auto guard = dyn_cast<GuardOp>(op))
      detail::collectSlice(guard.getCondition(), claimSlice);
    // Branch conditions and block-argument operands are part of the prefix
    // of every path through the function.
    if (op->hasTrait<OpTrait::IsTerminator>())
      for (Value operand : op->getOperands())
        detail::collectSlice(operand, claimSlice);
  });

  struct PathClause {
    Value condition;
    detail::Term term;
    std::string text;
    uint32_t line = 0;
    bool rejection = false; // marker: the path is a rejection path
    bool onRejectContract = false; // `vv.require {on_reject}`: a contract, not a hypothesis
    SourceLoc loc;
  };
  struct Incoming {
    llvm::DenseMap<Value, detail::Term> env;
    std::vector<detail::Term> parts;
    std::vector<std::string> partTexts;
    std::vector<PathClause> clauses;
  };

  Block *entryBlock = &entry;
  Block *observationBlock = regionPath.empty()
                                ? ensure->getBlock()
                                : regionPath.front()->getBlock();

  /// Successors of a top-level block, or false when the terminator is not a
  /// modelled control-flow operation.
  auto successorsOf = [&](Block *block,
                          llvm::SmallVectorImpl<Block *> &out) -> bool {
    Operation *terminator = block->getTerminator();
    if (!terminator)
      return false;
    if (isa<func::ReturnOp>(terminator))
      return true;
    if (auto branch = dyn_cast<cf::BranchOp>(terminator)) {
      out.push_back(branch.getDest());
      return true;
    }
    if (auto conditional = dyn_cast<cf::CondBranchOp>(terminator)) {
      out.push_back(conditional.getTrueDest());
      out.push_back(conditional.getFalseDest());
      return true;
    }
    return false;
  };

  llvm::SmallVector<Block *> allBlocks;
  for (Block &block : function.getBody())
    allBlocks.push_back(&block);

  // Predecessors and the blocks that can still reach the observation.
  llvm::DenseMap<Block *, llvm::SmallVector<Block *, 2>> predecessors;
  for (Block *block : allBlocks) {
    llvm::SmallVector<Block *, 2> successors;
    successorsOf(block, successors);
    for (Block *next : successors)
      predecessors[next].push_back(block);
  }
  llvm::DenseSet<Block *> canReachObservation;
  llvm::SmallVector<Block *> worklist{observationBlock};
  canReachObservation.insert(observationBlock);
  while (!worklist.empty()) {
    Block *block = worklist.pop_back_val();
    for (Block *predecessor : predecessors[block])
      if (canReachObservation.insert(predecessor).second)
        worklist.push_back(predecessor);
  }

  // Blocks reachable from the entry that can still reach the observation, in
  // topological order.  A block outside this set lies on a path that ends
  // before the observation and is not part of the claim's prefix.
  llvm::DenseSet<Block *> fromEntry;
  worklist.assign(1, entryBlock);
  fromEntry.insert(entryBlock);
  while (!worklist.empty()) {
    Block *block = worklist.pop_back_val();
    llvm::SmallVector<Block *, 2> successors;
    if (!successorsOf(block, successors))
      continue;
    for (Block *next : successors)
      if (canReachObservation.contains(next) &&
          fromEntry.insert(next).second)
        worklist.push_back(next);
  }
  llvm::DenseSet<Block *> relevant;
  for (Block *block : allBlocks)
    if (fromEntry.contains(block) && canReachObservation.contains(block))
      relevant.insert(block);

  llvm::DenseMap<Block *, unsigned> indegree;
  for (Block *block : relevant)
    indegree[block] = 0;
  for (Block *block : relevant) {
    llvm::SmallVector<Block *, 2> successors;
    if (!successorsOf(block, successors)) {
      state.gap(block->getTerminator() ? block->getTerminator()->getLoc() : ensure.getLoc(),
                "control-flow terminator '" +
                    (block->getTerminator() ? detail::opName(block->getTerminator())
                                            : std::string("<none>")) +
                    "' is not modelled by the Lean backend");
      continue;
    }
    for (Block *next : successors)
      if (relevant.contains(next))
        ++indegree[next];
  }
  llvm::SmallVector<Block *> blockOrder;
  for (Block *block : allBlocks)
    if (relevant.contains(block) && indegree[block] == 0)
      blockOrder.push_back(block);
  for (size_t index = 0; index < blockOrder.size(); ++index) {
    llvm::SmallVector<Block *, 2> successors;
    if (!successorsOf(blockOrder[index], successors))
      continue;
    for (Block *next : successors)
      if (relevant.contains(next) && --indegree[next] == 0)
        blockOrder.push_back(next);
  }
  if (blockOrder.size() != relevant.size()) {
    state.gap(ensure.getLoc(),
              "the observation point is guarded by a control-flow loop; loops "
              "are not modelled (they need a loop invariant)");
    relevant.clear();
    blockOrder.clear();
  }

  auto trueTerm = [&]() {
    return detail::makeTerm(state.boolType(), "true", "True",
                            std::make_shared<detail::BoolNode>(true));
  };
  auto complementary = [&](const detail::Term &left, const detail::Term &right) {
    std::string leftProp = detail::propOf(left);
    std::string rightProp = detail::propOf(right);
    return leftProp == "¬ (" + rightProp + ")" ||
           rightProp == "¬ (" + leftProp + ")";
  };
  auto conjunctionOf = [&](const std::vector<detail::Term> &parts) {
    return parts.empty() ? trueTerm() : compiler.conjoin(parts);
  };
  auto disjunctionOf = [&](const std::vector<detail::Term> &terms) {
    std::string prop;
    std::shared_ptr<detail::EvalNode> eval;
    for (const detail::Term &term : terms) {
      if (!prop.empty())
        prop += " ∨ ";
      prop += "(" + detail::propOf(term) + ")";
      eval = eval ? std::make_shared<detail::LogicNode>(/*isAnd=*/false, eval,
                                                       term.eval)
                  : term.eval;
    }
    return detail::makeTerm(state.boolType(), "", prop, eval);
  };

  // Joins merge each block argument into `if cond then value else ...` over
  // the incoming paths; the joined condition is the disjunction of the
  // incoming path conditions (dropped when the split was exhaustive).
  auto mergeStates = [&](std::vector<Incoming> &states,
                         Block *block) -> std::optional<Incoming> {
    if (states.empty())
      return std::nullopt;
    if (states.size() == 1)
      return states.front();
    Incoming merged;
    for (const auto &entry : states.front().env) {
      bool same = true;
      for (size_t index = 1; index < states.size(); ++index) {
        auto other = states[index].env.find(entry.first);
        if (other == states[index].env.end() ||
            other->second.expr != entry.second.expr) {
          same = false;
          break;
        }
      }
      if (same)
        merged.env.insert(entry);
    }
    for (Value argument : block->getArguments()) {
      struct Edge {
        detail::Term condition;
        detail::Term value;
        bool conditioned;
      };
      std::vector<Edge> edges;
      for (Incoming &state : states) {
        auto value = state.env.find(argument);
        if (value == state.env.end())
          return std::nullopt;
        bool conditioned = !state.parts.empty();
        edges.push_back({conditioned ? compiler.conjoin(state.parts)
                                     : trueTerm(),
                         value->second, conditioned});
      }
      std::stable_sort(edges.begin(), edges.end(),
                       [](const Edge &left, const Edge &right) {
                         return left.conditioned && !right.conditioned;
                       });
      detail::Term value = edges.back().value;
      for (size_t index = edges.size() - 1; index-- > 0;) {
        if (!edges[index].conditioned)
          return std::nullopt;
        auto eval = std::make_shared<detail::IteNode>(
            edges[index].condition.eval, edges[index].value.eval, value.eval);
        value = detail::makeTerm(
            value.type,
            "(if (" + detail::propOf(edges[index].condition) + ") then (" +
                edges[index].value.expr + ") else (" + value.expr + "))",
            "", eval);
      }
      merged.env[argument] = value;
    }
    bool unconditional = false;
    for (Incoming &state : states)
      if (state.parts.empty())
        unconditional = true;
    if (unconditional) {
      // The block is reachable without a condition on this path set.
    } else if (states.size() == 2 && states[0].parts.size() == 1 &&
               states[1].parts.size() == 1 &&
               complementary(states[0].parts[0], states[1].parts[0])) {
      // Exhaustive two-way split: no hypothesis needed at the join.
    } else {
      std::vector<detail::Term> disjuncts;
      for (Incoming &state : states)
        disjuncts.push_back(compiler.conjoin(state.parts));
      merged.parts.push_back(disjunctionOf(disjuncts));
      merged.partTexts.push_back(
          "merged paths reaching " +
          detail::sourceLocOf(block->getParentOp()->getLoc()).str());
    }
    // A clause is a hypothesis only if every path to this point executes it.
    for (const PathClause &clause : states.front().clauses) {
      bool everywhere = true;
      for (size_t index = 1; index < states.size() && everywhere; ++index) {
        bool present = false;
        for (const PathClause &other : states[index].clauses)
          if (other.line == clause.line && other.text == clause.text) {
            present = true;
            break;
          }
        everywhere = present;
      }
      if (everywhere)
        merged.clauses.push_back(clause);
    }
    return merged;
  };

  std::vector<detail::Term> foundParts;
  std::vector<std::string> foundPartTexts;
  std::vector<PathClause> foundClauses;
  bool found = false;
  const bool normalExit = task.header.exit == ExitKind::Return;

  // Walks one block's operations, descending into the `scf.if` regions that
  // contain the observation.  Returns false only on a translation gap.
  std::function<bool(Block &, unsigned, detail::Compiler &,
                     std::vector<detail::Term> &, std::vector<std::string> &,
                     std::vector<PathClause> &, Operation *&)>
      processBlock = [&](Block &block, unsigned depth, detail::Compiler &comp,
                         std::vector<detail::Term> &parts,
                         std::vector<std::string> &partTexts,
                         std::vector<PathClause> &clauses,
                         Operation *&terminator) -> bool {
    // What is established here is the path taken to this block: its clauses and
    // path conditions.  A branch the walk also explores is not established
    // unless the path actually goes through it.
    state.established.clear();
    for (const PathClause &clause : clauses)
      if (!clause.rejection && !clause.onRejectContract)
        state.established.push_back(clause.term);
    for (const detail::Term &part : parts)
      state.established.push_back(part);
    for (Operation &op : block) {
      if (&op == ensure.getOperation()) {
        detail::Term predicate;
        if (!comp.termFor(ensure.getCondition(), &predicate))
          return false;
        if (predicate.type->kind != TypeKind::Bool) {
          state.gap(op.getLoc(), "the observation predicate is not a boolean");
          return false;
        }
        bool onRejectionPath = false;
        for (const PathClause &entry : clauses)
          if (entry.rejection)
            onRejectionPath = true;
        if (rejectExit && !onRejectionPath) {
          state.gap(op.getLoc(),
                    "no rejection path reaches this observation: the path to it passes no `vv.guard {failure = 'reject'}` with a false condition and no `vv.observe {kind = 'reject'}`");
          return false;
        }
        if (task.header.exit == ExitKind::Return && onRejectionPath) {
          state.gap(op.getLoc(),
                    "this normal-return observation lies on a rejection path; a rejecting path has no normal return to check");
          return false;
        }
        model.state->claim = predicate;
        foundParts = parts;
        foundPartTexts = partTexts;
        foundClauses = clauses;
        found = true;
        return true;
      }

      if (depth < regionPath.size() && &op == regionPath[depth]) {
        auto ifOp = cast<scf::IfOp>(&op);
        detail::Term condition;
        if (!comp.termFor(ifOp.getCondition(), &condition))
          return false;
        Operation *next = depth + 1 < regionPath.size()
                              ? regionPath[depth + 1]
                              : ensure.getOperation();
        Region *chosen = nullptr;
        bool thenBranch = true;
        if (ifOp.getThenRegion().isAncestor(next->getParentRegion())) {
          chosen = &ifOp.getThenRegion();
        } else if (ifOp.getElseRegion().isAncestor(next->getParentRegion())) {
          chosen = &ifOp.getElseRegion();
          thenBranch = false;
        }
        if (!chosen) {
          state.gap(ensure.getLoc(),
                    "the observation point is not reachable through the "
                    "enclosing `scf.if` regions");
          return false;
        }
        detail::Term branchCondition =
            thenBranch ? condition : comp.negate(condition);
        parts.push_back(branchCondition);
        state.established.push_back(branchCondition);
        partTexts.push_back(std::string(thenBranch ? "then" : "else") +
                            "-branch of `scf.if` at " +
                            detail::sourceLocOf(op.getLoc()).str());
        if (!chosen->hasOneBlock()) {
          state.gap(op.getLoc(), "`scf.if` region with several blocks is not "
                                 "modelled");
          return false;
        }
        return processBlock(chosen->front(), depth + 1, comp, parts, partTexts,
                            clauses, terminator);
      }

      if (auto observe = dyn_cast<ObserveOp>(&op)) {
        if (observe.getKind() == "reject") {
          PathClause marker;
          marker.text = "rejection announced by `vv.observe` at " +
                        detail::sourceLocOf(op.getLoc()).str();
          marker.rejection = true;
          clauses.push_back(std::move(marker));
        }
        continue;
      }
      if (auto guard = dyn_cast<GuardOp>(&op)) {
        if (guard.getFailure() == "log")
          continue; // a guard that only logs refuses nothing
        detail::Term condition;
        if (!comp.termFor(guard.getCondition(), &condition))
          return false;
        SourceLoc where = detail::sourceLocOf(op.getLoc());
        if (guard.getFailure() == "reject" && normalExit) {
          // A normal return requires the guard to pass.  If its condition is
          // closed and false, no normal exit exists on this path.
          std::optional<bool> constant =
              condition.eval ? condition.eval->constantBool() : std::nullopt;
          if (constant && !*constant) {
            state.noNormalExit = true;
            state.noNormalExitLoc = where;
            state.noNormalExitCondition = condition;
            state.noNormalExitReason =
                "the rejecting `vv.guard` at " + where.str() +
                " refuses for every input (its condition is false)";
            return true;
          }
          if (constant && *constant)
            continue; // the guard always passes: no hypothesis needed
          parts.push_back(condition);
          partTexts.push_back("`vv.guard` at " + where.str() +
                              " passes (its condition holds)");
          state.established.push_back(condition);
          state.guardConditions = true;
          continue;
        }
        if (guard.getFailure() == "reject" && rejectExit) {
          bool already = false;
          for (const PathClause &entry : clauses)
            if (entry.rejection)
              already = true;
          if (already) {
            state.gap(op.getLoc(),
                      "several rejecting guards precede the observation; the backend cannot tell which one refused");
            return false;
          }
          parts.push_back(comp.negate(condition));
          partTexts.push_back("`vv.guard` at " + where.str() +
                              " refuses (its condition is false)");
          PathClause marker;
          marker.text = "rejection by `vv.guard` at " + where.str();
          marker.rejection = true;
          clauses.push_back(std::move(marker));
        } else {
          parts.push_back(condition);
          partTexts.push_back("`vv.guard` at " + where.str() +
                              " passes (its condition holds)");
        }
        continue;
      }
      if (auto require = dyn_cast<RequireOp>(&op)) {
        if (require.getOnReject() && rejectExit)
          continue; // its falsity forbids normal return; not a hypothesis of a rejection
        detail::Term condition;
        if (!comp.termFor(require.getCondition(), &condition))
          return false;
        SourceLoc where = detail::sourceLocOf(op.getLoc());
        PathClause clause;
        clause.condition = require.getCondition();
        clause.term = condition;
        clause.text = "require at " + where.str();
        clause.line = where.line;
        clause.loc = where;
        clause.onRejectContract = require.getOnReject();
        bool onRejectContract = clause.onRejectContract;
        clauses.push_back(std::move(clause));
        if (!onRejectContract)
          state.established.push_back(condition);
        continue;
      }
      if (auto assume = dyn_cast<AssumeOp>(&op)) {
        detail::Term condition;
        if (!comp.termFor(assume.getCondition(), &condition))
          return false;
        std::optional<bool> constant =
            condition.eval ? condition.eval->constantBool() : std::nullopt;
        if (constant && !*constant) {
          if (normalExit) {
            // The source marks the only path to a normal return unreachable.
            state.noNormalExit = true;
            state.noNormalExitLoc = detail::sourceLocOf(op.getLoc());
            state.noNormalExitCondition = condition;
            state.noNormalExitReason =
                "the source marks the path to the normal return unreachable "
                "(`vv.assume %false` at " +
                detail::sourceLocOf(op.getLoc()).str() + ")";
            return true;
          }
          state.gap(op.getLoc(),
                    "the observation point is unreachable: the path is "
                    "excluded by `vv.assume %false`");
          return false;
        }
        SourceLoc where = detail::sourceLocOf(op.getLoc());
        clauses.push_back({assume.getCondition(), condition,
                           "assume at " + where.str() + ": " +
                               assume.getReason().str(),
                           where.line});
        state.established.push_back(condition);
        continue;
      }

      if (op.hasTrait<OpTrait::IsTerminator>()) {
        terminator = &op;
        return true;
      }
      if (comp.skipped(&op))
        continue;
      if (!comp.compileOp(&op))
        return false;
    }
    state.gap(block.getParentOp()->getLoc(),
              "the observation point is not in the modelled execution path");
    return false;
  };

  llvm::DenseMap<Block *, std::vector<Incoming>> incomingStates;
  Incoming start;
  start.env = compiler.env; // formal parameters
  incomingStates[entryBlock].push_back(std::move(start));

  // The claim's own function is on the stack too: a call back to it is
  // recursion and must not expand forever.
  state.callStack.push_back(function.getSymName().str());
  for (Block *block : blockOrder) {
    auto statesIt = incomingStates.find(block);
    if (statesIt == incomingStates.end())
      continue; // not reachable from the entry on a path to the observation
    std::optional<Incoming> merged = mergeStates(statesIt->second, block);
    if (!merged) {
      state.gap(block->getParentOp()->getLoc(),
                "control-flow paths with different values cannot be merged for "
                "this observation");
      break;
    }
    detail::Compiler blockCompiler(state,
                                   detail::Compiler::Mode::ClaimPrefix);
    blockCompiler.slice = &claimSlice;
    blockCompiler.env = std::move(merged->env);
    std::vector<detail::Term> parts = std::move(merged->parts);
    std::vector<std::string> partTexts = std::move(merged->partTexts);
    std::vector<PathClause> clauses = std::move(merged->clauses);
    Operation *terminator = nullptr;
    if (!processBlock(*block, 0, blockCompiler, parts, partTexts, clauses,
                      terminator))
      break;
    if (found)
      break;
    if (state.noNormalExit)
      break;

    auto enqueue = [&](Block *destination, ValueRange operands,
                       std::vector<detail::Term> newParts,
                       std::vector<std::string> newTexts,
                       std::vector<PathClause> newClauses) -> bool {
      if (!relevant.contains(destination))
        return true; // this path ends before the observation
      detail::Compiler binder(state, detail::Compiler::Mode::ClaimPrefix);
      binder.slice = &claimSlice;
      binder.env = blockCompiler.env;
      if (!binder.bindBlockArguments(destination, operands, binder.env,
                                     terminator->getLoc()))
        return false;
      incomingStates[destination].push_back(
          {std::move(binder.env), std::move(newParts), std::move(newTexts),
           std::move(newClauses)});
      return true;
    };

    if (auto branch = dyn_cast_or_null<cf::BranchOp>(terminator)) {
      if (!enqueue(branch.getDest(), branch.getDestOperands(), parts, partTexts,
                   clauses))
        break;
    } else if (auto conditional =
                   dyn_cast_or_null<cf::CondBranchOp>(terminator)) {
      detail::Term condition;
      if (!blockCompiler.termFor(conditional.getCondition(), &condition))
        break;
      std::string where = detail::sourceLocOf(conditional.getLoc()).str();
      std::vector<detail::Term> trueParts = parts;
      std::vector<std::string> trueTexts = partTexts;
      trueParts.push_back(condition);
      trueTexts.push_back("then-edge of `cf.cond_br` at " + where);
      std::vector<detail::Term> falseParts = parts;
      std::vector<std::string> falseTexts = partTexts;
      falseParts.push_back(blockCompiler.negate(condition));
      falseTexts.push_back("else-edge of `cf.cond_br` at " + where);
      if (!enqueue(conditional.getTrueDest(),
                   conditional.getTrueDestOperands(), std::move(trueParts),
                   std::move(trueTexts), clauses))
        break;
      if (!enqueue(conditional.getFalseDest(),
                   conditional.getFalseDestOperands(), std::move(falseParts),
                   std::move(falseTexts), clauses))
        break;
    } else if (isa_and_nonnull<func::ReturnOp>(terminator)) {
      // This path ends before the observation: not a path to this claim.
    } else if (terminator) {
      state.gap(terminator->getLoc(),
                "control-flow operation '" + detail::opName(terminator) +
                    "' is not modelled by the Lean backend");
      break;
    }
  }
  state.callStack.pop_back();

  if (!found && !state.noNormalExit && state.gaps.empty())
    state.gap(ensure.getLoc(),
              "the observation point is not reachable in the modelled control "
              "flow");

  // Path conditions are hypotheses of the claim.
  std::string branchScope;
  for (size_t index = 0; index < foundParts.size(); ++index) {
    model.state->conditions.push_back(foundParts[index]);
    std::string text = index < foundPartTexts.size()
                           ? foundPartTexts[index]
                           : "path condition " + std::to_string(index + 1);
    // `condTexts` holds the label only; the materialisation below appends the
    // condition itself so the two can never drift.
    model.condTexts.push_back(text);
    branchScope += (branchScope.empty() ? "" : "; ") + text + " — " +
                   detail::propOf(foundParts[index]);
  }
  if (!branchScope.empty())
    model.scope += "; path conditions: " + branchScope;
  // Summary values and the postconditions that hold after the call.
  for (const auto &fresh : state.freshValues) {
    Param parameter;
    parameter.name = fresh.second;
    parameter.type = fresh.first;
    model.params.push_back(std::move(parameter));
    model.state->paramRanges.push_back(detail::ParamRange{});
  }
  for (const auto &fact : state.summaryFacts) {
    model.state->conditions.push_back(fact.first);
    model.condTexts.push_back(fact.second);
  }
  // A hint that names a function this claim never calls is ignored, and the
  // report says why: the summary is not about anything here.
  if (task.logic)
    for (const verification::TheoremHint &hint : task.logic->theorems) {
      bool used = false;
      for (const std::string &id : state.usedTheorems)
        if (id == hint.claimId)
          used = true;
      if (used)
        continue;
      bool noted = false;
      for (const std::string &note : state.hintNotes)
        if (note.find(hint.claimId) != std::string::npos)
          noted = true;
      if (noted)
        continue;
      bool called = false;
      for (const std::string &function : state.inlinedFunctions)
        if (function == hint.function ||
            llvm::StringRef(function).ends_with("_" + hint.function))
          called = true;
      for (const verification::TheoremHint &other : task.logic->theorems)
        if (other.function == hint.function)
          for (const std::string &id : state.usedTheorems)
            if (id == other.claimId)
              called = true;
      if (!called)
        state.hintNotes.push_back("ignored theorem hint " + hint.claimId +
                                  ": it is for @" + hint.function +
                                  ", which this claim does not call");
    }
  model.usedTheorems = state.usedTheorems;
  model.inlinedFunctions = state.inlinedFunctions;
  model.hintNotes = state.hintNotes;
  if (!state.usedTheorems.empty())
    model.scope += "; route: used theorem " + state.usedTheorems.front();
  else if (!state.inlinedFunctions.empty())
    model.scope += "; route: inlined @" + state.inlinedFunctions.front();

  model.noNormalExit = state.noNormalExit;
  model.noNormalExitLoc = state.noNormalExitLoc;
  model.noNormalExitReason = state.noNormalExitReason;
  if (state.noNormalExit)
    model.noExitProp = detail::propOf(state.noNormalExitCondition);
  model.guardConditions = state.guardConditions;


  // Resolve explicitly listed entry conditions by their source location.  The
  // condition value comes from the path walk, which compiled the clause in the
  // block that executes it.
  std::vector<uint32_t> explicitLines;
  if (explicitConditions) {
    for (const std::string &text : explicitTexts) {
      std::optional<detail::ClauseRef> reference =
          detail::referencedClause(text);
      bool isAssume = llvm::StringRef(text).starts_with("assume@");
      if (!reference) {
        state.gap(ensure.getLoc(),
                  "entry condition '" + text +
                      "' is not a `require@<line>` / `assume@<line>` reference");
        continue;
      }
      explicitLines.push_back(reference->line);
      const PathClause *foundClause = nullptr;
      for (const PathClause &clause : foundClauses)
        if (!clause.rejection && clause.line == reference->line) {
          foundClause = &clause;
          break;
        }
      if (!foundClause) {
        Operation *clause =
            detail::findClause(function, *reference, !isAssume);
        if (rejectExit && clause) {
          auto onReject = dyn_cast<RequireOp>(clause);
          if (onReject && onReject.getOnReject())
            continue; // forbids normal return only; not a hypothesis of a rejection
        }
        state.gap(ensure.getLoc(),
                  clause
                      ? "entry condition '" + text +
                            "' is not on the execution path that reaches the "
                            "observation"
                      : "entry condition '" + text +
                            "' does not name a clause in the module (expected "
                            "`require@<line>` or `require@<line>:<column>`)");
        continue;
      }
      if (foundClause->onRejectContract)
        continue; // checked as an obligation below, not assumed
      model.state->conditions.push_back(foundClause->term);
      model.condTexts.push_back(text);
    }
  }

  // Clauses on the path that the task did not list are still hypotheses: the
  // core's entry-prefix derivation only walks the entry block, so a `require`
  // inside a branch would otherwise be dropped.
  for (const PathClause &clause : foundClauses) {
    if (clause.onRejectContract) {
      // Normal return is forbidden where this condition is false, so reaching
      // the observation with it false is a violation.  It is an obligation the
      // kernel must prove from the path hypotheses, never an assumption.
      detail::PendingObligation pending;
      pending.description =
          "normal return is forbidden where the `on_reject` require at " +
          clause.loc.str() + " does not hold";
      pending.loc = clause.loc;
      pending.term = clause.term;
      pending.onReject = true;
      state.obligations.push_back(std::move(pending));
      model.scope += "; on_reject contract at " + clause.loc.str() + ": " +
                     detail::propOf(clause.term);
      model.onRejectTexts.push_back("on_reject require at " + clause.loc.str() +
                                    " — " + detail::propOf(clause.term));
      continue;
    }
    if (clause.rejection) {
      model.scope += "; " + clause.text;
      continue;
    }
    if (std::find(explicitLines.begin(), explicitLines.end(), clause.line) !=
        explicitLines.end())
      continue;
    model.state->conditions.push_back(clause.term);
    model.condTexts.push_back(clause.text);
  }

  // Per-path mode: the edges the path script chose inside inlined callees are
  // hypotheses of the claim, in the order they were met.
  for (size_t index = 0; index < state.forcedConditions.size(); ++index) {
    model.state->conditions.push_back(state.forcedConditions[index]);
    model.condTexts.push_back(state.forcedTexts[index]);
    model.scope += "; path: " + state.forcedTexts[index] + " — " +
                   detail::propOf(state.forcedConditions[index]);
  }
  if (state.trace) {
    state.trace->callees = state.calleeLog;
    state.trace->conditions.clear();
    for (size_t index = 0; index < foundParts.size(); ++index)
      state.trace->conditions.push_back(
          (index < foundPartTexts.size() ? foundPartTexts[index]
                                         : std::string("path condition")) +
          " — " + detail::propOf(foundParts[index]));
    std::string description;
    for (size_t index = 0; index < state.forcedConditions.size(); ++index) {
      state.trace->conditions.push_back(
          state.forcedTexts[index] + " — " +
          detail::propOf(state.forcedConditions[index]));
      description += (description.empty() ? "" : "; ") + state.forcedTexts[index];
    }
    state.trace->description = description;
  }

  // Domain text is reported but not translated: the generated theorem is stated
  // over the full parameter domains, which is stronger than the declared
  // domain.  An empty or absent domain leaves that unchanged.
  if (!task.header.domain.empty())
    model.assumptions.push_back(
        "declared input domain (not translated by lean v1; the proof covers the "
        "full parameter types): " + task.header.domain);

  model.trustedScopes = state.trustedScopes;
  if (state.usedEuclideanDivision)
    model.assumptions.push_back(
        "division and remainder are modelled as Int.ediv / Int.emod "
        "(Euclidean); a source language with another rounding rule is not "
        "distinguished by vv.div / vv.rem");
  model.assumptions.insert(model.assumptions.end(), state.assumptions.begin(),
                           state.assumptions.end());

  // Materialise definitions and obligations.  Summary results add parameters,
  // so the binder text is rebuilt from the final parameter list.
  state.paramDecls.clear();
  state.paramArgs.clear();
  for (const Param &parameter : model.params) {
    state.paramDecls += "(" + parameter.name + " : " + parameter.type->lean + ") ";
    if (!state.paramArgs.empty())
      state.paramArgs += " ";
    state.paramArgs += parameter.name;
  }
  std::string params = state.paramDecls;
  std::string args = state.paramArgs;
  for (size_t index = 0; index < model.state->conditions.size(); ++index) {
    std::string name = "vv_cond_" + std::to_string(index) + "_" +
                       detail::sanitizeIdent(function.getSymName(), "f");
    const detail::Term &condition = model.state->conditions[index];
    model.condDefs.push_back("def " + name + " " + params + ": Prop := " +
                             detail::propOf(condition));
    model.condNames.push_back(name);
    model.condTexts[index] =
        (index < model.condTexts.size() ? model.condTexts[index] + " — " : "") +
        detail::propOf(condition);
  }
  if (found) {
    model.claimProp = detail::propOf(model.state->claim);
    model.claimDef = "def " + model.claimName + " " + params + ": Prop := " +
                     detail::propOf(model.state->claim);
  } else {
    model.claimDef = "def " + model.claimName + " " + params +
                     ": Prop := False";
  }

  // Obligations: only those reached while compiling the claim's slice.
  for (detail::PendingObligation &pending : state.obligations) {
    std::string name = "vv_obl_" + std::to_string(model.obligations.size());
    std::string definition = "def " + name + " " + params + ": Prop := " +
                             detail::propOf(pending.term);
    Obligation obligation;
    obligation.name = name;
    obligation.def = definition;
    obligation.description = pending.description;
    obligation.loc = pending.loc;
    obligation.onReject = pending.onReject;
    model.obligations.push_back(std::move(obligation));
    model.state->obligations.push_back(pending.term);
    model.state->obligationLocs.push_back(pending.loc);
    model.state->obligationDescriptions.push_back(pending.description);
  }

  model.state->intLiterals = state.intLiterals;
  model.state->stringLiterals = state.stringLiterals;
  model.recordDecls = state.recordDecls;
  model.foldSites = state.foldSites;
  model.inductionSite = model.inductionCandidate();
  model.gaps = state.gaps;
  model.ok = true;

  // Best-effort function definitions for the artifact: the callee definitions
  // are what a checked theorem would be instantiated against once the core
  // publishes per-function theorems.  A failure here is not a claim gap.
  for (const auto &entryFunction : state.functions) {
    func::FuncOp callee = entryFunction.second;
    if (callee.isDeclaration() || callee.getBody().empty())
      continue;
    detail::OpState local;
    local.module = module;
    local.functions = state.functions;
    std::string defParams;
    detail::Compiler definitionCompiler(local,
                                        detail::Compiler::Mode::FunctionDef);
    std::vector<detail::Term> parameters;
    for (auto [index, argument] : llvm::enumerate(callee.getArguments())) {
      std::string name = "x" + std::to_string(index);
      LeanTypePtr type =
          local.typeOf(argument.getType(), argument.getLoc());
      defParams += "(" + name + " : " + type->lean + ") ";
      auto node = std::make_shared<detail::VarNode>(index);
      parameters.push_back(detail::makeTerm(type, name, "", node));
    }
    detail::Term returned;
    if (!definitionCompiler.compileBody(callee, parameters, &returned))
      continue;
    // The definition may mention record types the claim's own slice never
    // touched (a record-typed parameter of a callee, for example).
    detail::mergeRecordDecls(model.recordDecls, local.recordDecls);
    if (!returned.type)
      continue; // void function: no value definition to emit
    std::string name =
        "vv_def_" + detail::sanitizeIdent(callee.getSymName(), "f");
    model.functionDefs.push_back("def " + name + " " + defParams + ": " +
                                 returned.type->lean + " := " + returned.expr);
    model.functionDefNames.push_back(name);
  }

  return model;
}

//===----------------------------------------------------------------------===//
// Rendering
//===----------------------------------------------------------------------===//

std::string ClaimModel::paramBinders() const {
  std::string result;
  for (const Param &parameter : params)
    result += "(" + parameter.name + " : " + parameter.type->lean + ") ";
  return result;
}

std::string ClaimModel::argumentList() const {
  std::string result;
  for (const Param &parameter : params) {
    if (!result.empty())
      result += " ";
    result += parameter.name;
  }
  return result;
}

std::vector<std::string> ClaimModel::simpLemmas() const {
  std::vector<std::string> lemmas;
  for (const std::string &name : functionDefNames)
    lemmas.push_back(name);
  for (const std::string &name : condNames)
    lemmas.push_back(name);
  lemmas.push_back(claimName);
  for (const Obligation &obligation : obligations)
    lemmas.push_back(obligation.name);
  lemmas.push_back("vvInRange");
  // Folds over concrete lists compute by these lemmas; a symbolic list is left
  // alone (no induction is attempted), so such a claim stays unproved.
  for (const char *name : {"List.foldl", "List.nil_append", "List.cons_append", "List.singleton_append", "List.length_cons", "List.length_nil", "List.length_append"})
    lemmas.push_back(name);
  return lemmas;
}

std::string ClaimModel::theoremStatement(bool includeObligationHyps) const {
  std::string statement;
  if (!params.empty())
    statement = "∀ " + paramBinders() + ", ";
  std::vector<std::string> hypotheses;
  for (const Param &parameter : params)
    for (const std::string &bound : parameter.bounds)
      hypotheses.push_back(bound);
  for (const std::string &name : condNames)
    hypotheses.push_back("(" + name + " " + argumentList() + ")");
  if (includeObligationHyps)
    for (const Obligation &obligation : obligations)
      hypotheses.push_back("(" + obligation.name + " " + argumentList() + ")");
  for (const std::string &hypothesis : hypotheses)
    statement += hypothesis + " → ";
  statement += "(" + claimName;
  if (!argumentList().empty())
    statement += " " + argumentList();
  statement += ")";
  return statement;
}

std::string ClaimModel::definitionsText() const {
  std::string text;
  // A blank line between declarations keeps diagnostics line-addressable.
  for (const std::string &decl : recordDecls)
    text += decl + "\n\n";
  for (const std::string &def : functionDefs)
    text += def + "\n\n";
  for (const std::string &def : condDefs)
    text += def + "\n\n";
  if (!claimDef.empty())
    text += claimDef + "\n\n";
  for (const Obligation &obligation : obligations) {
    text += "-- obligation: " + obligation.description + " at " +
            obligation.loc.str() + "\n";
    text += obligation.def + "\n\n";
  }
  return text;
}

namespace {

/// `split <;> split <;> ... <;> finish` for every depth up to `depth`.
/// `split` fails on a goal without an `if`, so the alternatives are tried
/// innermost-shallowest first; the final `finish` handles goals with no branch
/// at all.
std::string splitChain(unsigned depth, const std::string &finish) {
  std::string chain = finish;
  for (unsigned index = 0; index < depth; ++index)
    chain = "split <;> " + chain;
  return chain;
}

std::string proofBattery(const std::vector<std::string> &lemmas,
                         const std::string &introNames) {
  std::string simpSet;
  for (const std::string &lemma : lemmas)
    simpSet += lemma + ", ";
  if (!simpSet.empty())
    simpSet.resize(simpSet.size() - 2);

  // A callee with a switch lowers to a chain of `if`s; the claim then needs
  // case analysis on the branch conditions.  Try a bounded set of split
  // depths, since a branch may contain no further `if`.
  constexpr unsigned kMaxSplitDepth = 8;
  auto withSplits = [&](const std::string &finish) {
    std::string alternatives;
    for (unsigned depth = 1; depth <= kMaxSplitDepth; ++depth)
      alternatives += "| (" + splitChain(depth, finish) + ") ";
    alternatives += "| (" + finish + ")";
    return "(simp only [" + simpSet + "] at *; first " + alternatives + ")";
  };

  std::string body;
  if (!introNames.empty())
    body += "  intro " + introNames + "\n";
  body += "  first\n";
  body += "    | (simp only [" + simpSet + "] at *; omega)\n";
  body += "    | (simp only [" + simpSet + "] at *; decide)\n";
  body += "    | (simp only [" + simpSet + "] at *; trivial)\n";
  body += "    | (simp only [" + simpSet + "] at *; simp_all)\n";
  body += "    | (simp only [" + simpSet + "] at *; constructor <;> trivial)\n";
  body += "    | (simp only [" + simpSet + "] at *; constructor <;> omega)\n";
  body += "    | " + withSplits("omega") + "\n";
  body += "    | " + withSplits("simp_all") + "\n";
  body += "    | " + withSplits("trivial") + "\n";
  body += "    | (simp only [" + simpSet + "] at *)\n";
  body += "    | (simp [" + simpSet + "] at *)\n";
  return body;
}

std::string introNamesFor(const ClaimModel &model, bool includeObligations) {
  std::string names;
  for (const Param &parameter : model.params) {
    if (!names.empty())
      names += " ";
    names += parameter.name;
  }
  unsigned index = 0;
  for (const Param &parameter : model.params)
    for (size_t bound = 0; bound < parameter.bounds.size(); ++bound) {
      names += " hb" + std::to_string(index++);
      (void)bound;
    }
  for (size_t condition = 0; condition < model.condNames.size(); ++condition)
    names += " hc" + std::to_string(condition);
  if (includeObligations)
    for (size_t obligation = 0; obligation < model.obligations.size();
         ++obligation)
      names += " ho" + std::to_string(obligation);
  return names;
}

std::string renderConcrete(const LeanType &type, const ConcreteValue &value) {
  switch (type.kind) {
  case TypeKind::Int:
  case TypeKind::MachineInt: {
    // A negative literal must be parenthesised and every literal is ascribed:
    // with no expected type Lean would read a closed expression at Nat, where
    // subtraction truncates.
    std::string literal = detail::int128ToString(value.i);
    return "(" + literal + " : Int)";
  }
  case TypeKind::Bool:
    return value.b ? "true" : "false";
  case TypeKind::String:
    return detail::escapeLeanString(value.s);
  case TypeKind::Seq: {
    // A Lean list literal; every element is rendered with its own type so a
    // negative integer stays parenthesised.
    std::string text = "([";
    for (size_t index = 0; index < value.elements.size(); ++index) {
      if (index)
        text += ", ";
      text += renderConcrete(*type.fieldTypes[0], value.elements[index]);
    }
    text += "] : " + type.lean + ")";
    return text;
  }
  case TypeKind::Record: {
    std::string text = "({ ";
    for (size_t index = 0; index < type.fieldLean.size(); ++index) {
      const ConcreteValue *fieldValue = nullptr;
      for (const auto &field : value.fields)
        if (field.first == type.fieldLean[index]) {
          fieldValue = &field.second;
          break;
        }
      if (!fieldValue)
        return "default";
      text += type.fieldLean[index] + " := " +
              renderConcrete(*type.fieldTypes[index], *fieldValue) + ", ";
    }
    text += "} : " + type.lean + ")";
    return text;
  }
  }
  return "0";
}

} // namespace

std::string ClaimModel::renderProofFile(bool withObligationTheorems) const {
  std::string text;
  text += "-- Generated by veryveri-lean for claim " + claimId + "\n";
  text += "-- observation point: " + observation.str() + " (" + function +
          ")\n";
  text += "-- The kernel accepts this file only if every theorem below is\n";
  text += "-- proved; `#print axioms` records the trusted base.\n\n";
  text += definitionsText();

  std::vector<std::string> lemmas = simpLemmas();
  if (withObligationTheorems) {
    for (size_t index = 0; index < obligations.size(); ++index) {
      const Obligation &obligation = obligations[index];
      std::string statement;
  if (!params.empty())
    statement = "∀ " + paramBinders() + ", ";
      std::vector<std::string> hypotheses;
      for (const Param &parameter : params)
        for (const std::string &bound : parameter.bounds)
          hypotheses.push_back(bound);
      for (const std::string &name : condNames)
        hypotheses.push_back("(" + name + " " + argumentList() + ")");
      for (const std::string &hypothesis : hypotheses)
        statement += hypothesis + " → ";
      statement += "(" + obligation.name;
      if (!argumentList().empty())
        statement += " " + argumentList();
      statement += ")";
      std::string intro = introNamesFor(*this, /*includeObligations=*/false);
      text += "-- obligation: " + obligation.description + " at " +
              obligation.loc.str() + "\n";
      text += "theorem " + obligation.name + "_holds : " + statement + " := by\n";
      text += proofBattery(lemmas, intro) + "\n";
      text += "#print axioms " + obligation.name + "_holds\n\n";
    }
  }

  if (useInduction)
    text += inductionTheoremsText();
  text += "-- claim: " + observationNote + "\n";
  text += "theorem " + claimTheoremName() + " : " +
          theoremStatement(/*includeObligationHyps=*/true) + " := by\n";
  if (useInduction && inductionSite >= 0) {
    // Inductive route: the claim is its own invariant, abstracted over the
    // fold result, and `vv_foldl_preserves` (proved once in the prelude)
    // closes it from the base and step theorems.
    const FoldSite &site = foldSites[inductionSite];
    std::string args = argumentList();
    std::string names = introNamesFor(*this, /*includeObligations=*/true);
    std::string plain = introNamesFor(*this, /*includeObligations=*/false);
    if (!names.empty())
      text += "  intro " + names + "\n";
    text += "  exact vv_foldl_preserves (fun (vv_r : " + site.accType + ") => " +
            claimName + "_inv" + (args.empty() ? std::string() : " " + args) +
            " vv_r) (fun (" + site.accName + " : " + site.accType + ") (" +
            site.elementName + " : " + site.elementType + ") => (" +
            site.bodyExpr + ")) (" + site.seqExpr + ") (" + site.initExpr +
            ") (" + claimName + "_ind_base" +
            (plain.empty() ? std::string() : " " + plain) + ") (" + claimName +
            "_ind_step" + (plain.empty() ? std::string() : " " + plain) + ")\n";
  } else {
    text += proofBattery(lemmas, introNamesFor(*this, /*includeObligations=*/true)) +
            "\n";
  }
  text += "#print axioms " + claimTheoremName() + "\n\n";

  if (withObligationTheorems) {
    // Compose the obligation theorems with the claim so the report can cite a
    // theorem stated for every parameter under the entry conditions alone.
    std::string names = introNamesFor(*this, /*includeObligations=*/false);
    std::string applied = names;
    std::string applications;
    for (const Obligation &obligation : obligations) {
      applications += " (" + obligation.name + "_holds";
      if (!applied.empty())
        applications += " " + applied;
      applications += ")";
    }
    text += "-- unconditional conclusion: obligations discharged\n";
    text += "theorem " + provedTheoremName() + " : " +
            theoremStatement(/*includeObligationHyps=*/false) + " := by\n";
    if (!names.empty())
      text += "  intro " + names + "\n";
    text += "  exact " + claimTheoremName();
    if (!applied.empty())
      text += " " + applied;
    text += applications + "\n";
    text += "#print axioms " + provedTheoremName() + "\n";
  }
  return text;
}

static std::string replaceAllText(std::string text, const std::string &from,
                                  const std::string &to) {
  if (from.empty())
    return text;
  size_t position = 0;
  while ((position = text.find(from, position)) != std::string::npos) {
    text.replace(position, from.size(), to);
    position += to.size();
  }
  return text;
}

int ClaimModel::inductionCandidate() const {
  if (claimProp.empty())
    return -1;
  for (size_t index = 0; index < foldSites.size(); ++index)
    if (!foldSites[index].expr.empty() &&
        claimProp.find(foldSites[index].expr) != std::string::npos)
      return (int)index;
  return -1;
}

std::string ClaimModel::inductionTheoremsText() const {
  if (inductionSite < 0)
    return std::string();
  const FoldSite &site = foldSites[inductionSite];
  std::string args = argumentList();
  std::string invName = claimName + "_inv";
  auto invOf = [&](const std::string &value) {
    return "(" + invName + (args.empty() ? std::string() : " " + args) + " " +
           value + ")";
  };
  std::vector<std::string> lemmas = simpLemmas();
  lemmas.push_back(invName);
  // The hypotheses are the same as the claim theorem's, without obligations.
  std::string prefix;
  if (!params.empty())
    prefix = "∀ " + paramBinders() + ", ";
  for (const Param &parameter : params)
    for (const std::string &bound : parameter.bounds)
      prefix += bound + " → ";
  for (const std::string &name : condNames)
    prefix += "(" + name + " " + args + ") → ";
  std::string intro = introNamesFor(*this, /*includeObligations=*/false);
  std::string text;
  text += "-- inductive route over the fold at " + site.loc.str() +
          ": the invariant is the claim itself, abstracted over the fold result\n";
  text += "def " + invName + " " + paramBinders() + "(vv_r : " + site.accType +
          ") : Prop := " + replaceAllText(claimProp, site.expr, "vv_r") + "\n\n";
  text += "theorem " + claimName + "_ind_base : " + prefix +
          invOf("(" + site.initExpr + ")") + " := by\n";
  text += proofBattery(lemmas, intro) + "\n";
  text += "#print axioms " + claimName + "_ind_base\n\n";
  text += "theorem " + claimName + "_ind_step : " + prefix + "∀ (" +
          site.accName + " : " + site.accType + ") (" + site.elementName +
          " : " + site.elementType + "), " + invOf(site.accName) + " → " +
          invOf("(" + site.bodyExpr + ")") + " := by\n";
  text += proofBattery(lemmas, intro + (intro.empty() ? std::string() : " ") +
                                   site.accName + " " + site.elementName +
                                   " hinv") + "\n";
  text += "#print axioms " + claimName + "_ind_step\n\n";
  return text;
}

std::string ClaimModel::renderNoExitFile() const {
  std::vector<std::string> lemmas = simpLemmas();
  std::string body;
  body += "-- Generated by veryveri-lean: the explicit normal-return clause has\n";
  body += "-- no normal exit.  The kernel must accept that the false guard\n";
  body += "-- condition cannot hold.\n\n";
  body += definitionsText();
  std::string statement;
  if (!params.empty())
    statement = "∀ " + paramBinders() + ", ";
  statement += "¬ (" + noExitProp + ")";
  std::string intros;
  for (const Param &parameter : params)
    intros += (intros.empty() ? "" : " ") + parameter.name;
  body += "theorem vv_no_normal_exit : " + statement + " := by\n";
  if (!intros.empty())
    body += "  intro " + intros + "\n";
  body += "  first\n";
  std::string simpSet;
  for (const std::string &lemma : lemmas)
    simpSet += lemma + ", ";
  if (!simpSet.empty())
    simpSet.resize(simpSet.size() - 2);
  body += "    | decide\n";
  body += "    | (simp only [" + simpSet + "] at *; decide)\n";
  body += "    | (simp only [" + simpSet + "] at *; simp_all)\n";
  body += "    | (simp only [" + simpSet + "] at *; omega)\n";
  body += "#print axioms vv_no_normal_exit\n";
  return body;
}

std::string ClaimModel::renderCounterexampleFile(
    const std::vector<ConcreteValue> &args, const std::string &theoremName,
    int violatedObligation) const {
  std::vector<std::string> conjuncts;
  for (size_t index = 0; index < params.size() && index < args.size(); ++index) {
    for (const std::string &bound : params[index].bounds) {
      // Substitute the parameter by its concrete value.  Only whole
      // identifiers are replaced so `x1` never rewrites `x10`.
      std::string substituted = bound;
      const std::string &name = params[index].name;
      std::string rendered = renderConcrete(*params[index].type, args[index]);
      size_t position = 0;
      while ((position = substituted.find(name, position)) != std::string::npos) {
        bool leftBoundary =
            position == 0 || !(llvm::isAlnum(substituted[position - 1]) ||
                               substituted[position - 1] == '_');
        size_t after = position + name.size();
        bool rightBoundary =
            after >= substituted.size() ||
            !(llvm::isAlnum(substituted[after]) || substituted[after] == '_');
        if (leftBoundary && rightBoundary) {
          substituted.replace(position, name.size(), rendered);
          position += rendered.size();
        } else {
          position += name.size();
        }
      }
      conjuncts.push_back("(" + substituted + ")");
    }
  }
  std::string argList;
  for (size_t index = 0; index < args.size(); ++index) {
    if (!argList.empty())
      argList += " ";
    argList += renderConcrete(*params[index].type, args[index]);
  }
  for (const std::string &name : condNames)
    conjuncts.push_back("(" + name + " " + argList + ")");
  for (size_t index = 0; index < obligations.size(); ++index)
    if (static_cast<int>(index) != violatedObligation)
      conjuncts.push_back("(" + obligations[index].name + " " + argList + ")");
  if (violatedObligation >= 0)
    conjuncts.push_back("¬ (" + obligations[violatedObligation].name + " " +
                        argList + ")");
  else
    conjuncts.push_back("¬ (" + claimName + " " + argList + ")");

  std::string body;
  for (size_t index = 0; index < conjuncts.size(); ++index) {
    if (index)
      body += " ∧\n  ";
    body += conjuncts[index];
  }

  std::string simpSet;
  for (const std::string &lemma : simpLemmas())
    simpSet += lemma + ", ";
  if (!simpSet.empty())
    simpSet.resize(simpSet.size() - 2);

  std::string text;
  text += "-- Generated by veryveri-lean: concrete counterexample instance.\n";
  text += "-- A kernel acceptance here is what makes the result `violated`.\n\n";
  text += definitionsText();
  text += "theorem " + theoremName + " :\n  " + body + " := by\n";
  text += "  first\n";
  text += "    | decide\n";
  text += "    | (simp only [" + simpSet + "] at *; decide)\n";
  text += "    | (simp only [" + simpSet + "] at *; decide)\n";
  text += "#print axioms " + theoremName + "\n";
  return text;
}

//===----------------------------------------------------------------------===//
// Concrete counterexample search
//===----------------------------------------------------------------------===//

namespace {

void intCandidates(const detail::ModelState &state, const LeanType &type,
                   std::vector<ConcreteValue> &out) {
  std::vector<__int128> values = {0, 1, -1, 2, -2, 3, -3, 5, -5, 10, -10,
                                  100, -100, 7, -7};
  for (__int128 literal : state.intLiterals) {
    values.push_back(literal);
    values.push_back(literal + 1);
    values.push_back(literal - 1);
  }
  if (type.kind == TypeKind::MachineInt) {
    __int128 lo = -(__int128(1) << (type.width - 1));
    __int128 hi = (__int128(1) << (type.width - 1)) - 1;
    values.push_back(lo);
    values.push_back(hi);
    values.push_back(lo + 1);
    values.push_back(hi - 1);
    values.push_back(lo + 2);
    values.push_back(hi - 2);
  }
  std::vector<__int128> unique;
  for (__int128 value : values) {
    if (type.kind == TypeKind::MachineInt) {
      __int128 lo = -(__int128(1) << (type.width - 1));
      __int128 hi = (__int128(1) << (type.width - 1)) - 1;
      if (value < lo || value > hi)
        continue;
    }
    if (std::find(unique.begin(), unique.end(), value) == unique.end())
      unique.push_back(value);
  }
  for (__int128 value : unique) {
    ConcreteValue candidate;
    candidate.kind = ConcreteValue::Kind::Int;
    candidate.i = value;
    out.push_back(std::move(candidate));
  }
}

void candidatesFor(const detail::ModelState &state, const LeanType &type,
                   std::vector<ConcreteValue> &out, unsigned depth = 0) {
  if (depth > 2)
    return;
  switch (type.kind) {
  case TypeKind::Int:
  case TypeKind::MachineInt:
    intCandidates(state, type, out);
    return;
  case TypeKind::Bool: {
    ConcreteValue falseValue;
    falseValue.kind = ConcreteValue::Kind::Bool;
    falseValue.b = false;
    out.push_back(falseValue);
    ConcreteValue trueValue;
    trueValue.kind = ConcreteValue::Kind::Bool;
    trueValue.b = true;
    out.push_back(trueValue);
    return;
  }
  case TypeKind::String: {
    std::vector<std::string> values = {"", "active", "closed"};
    for (const std::string &literal : state.stringLiterals)
      values.push_back(literal);
    for (const std::string &value : values) {
      ConcreteValue candidate;
      candidate.kind = ConcreteValue::Kind::String;
      candidate.s = value;
      out.push_back(std::move(candidate));
    }
    return;
  }
  case TypeKind::Seq: {
    // The empty sequence, singletons and short pairs built from the element
    // candidates; enough to separate the empty, one-element and longer cases.
    ConcreteValue empty;
    empty.kind = ConcreteValue::Kind::Seq;
    out.push_back(empty);
    std::vector<ConcreteValue> elements;
    candidatesFor(state, *type.fieldTypes[0], elements, depth + 1);
    if (elements.size() > 6)
      elements.resize(6);
    for (const ConcreteValue &element : elements) {
      ConcreteValue one = empty;
      one.elements.push_back(element);
      out.push_back(std::move(one));
    }
    size_t pairs = std::min<size_t>(elements.size(), 3);
    for (size_t first = 0; first < pairs; ++first)
      for (size_t second = 0; second < pairs; ++second) {
        ConcreteValue two = empty;
        two.elements.push_back(elements[first]);
        two.elements.push_back(elements[second]);
        out.push_back(std::move(two));
      }
    return;
  }
  case TypeKind::Record: {
    // Cartesian product over the fields, capped so the search stays bounded.
    std::vector<ConcreteValue> current;
    ConcreteValue empty;
    empty.kind = ConcreteValue::Kind::Record;
    current.push_back(empty);
    for (size_t index = 0; index < type.fieldLean.size(); ++index) {
      std::vector<ConcreteValue> fieldValues;
      candidatesFor(state, *type.fieldTypes[index], fieldValues, depth + 1);
      std::vector<ConcreteValue> next;
      for (const ConcreteValue &prefix : current) {
        for (const ConcreteValue &field : fieldValues) {
          ConcreteValue extended = prefix;
          extended.fields.emplace_back(type.fieldLean[index], field);
          next.push_back(std::move(extended));
          if (next.size() > 256)
            break;
        }
        if (next.size() > 256)
          break;
      }
      current = std::move(next);
    }
    for (ConcreteValue &value : current)
      out.push_back(std::move(value));
    return;
  }
  }
}

} // namespace

Counterexample searchCounterexample(const ClaimModel &model, unsigned budget,
                                    int targetObligation) {
  Counterexample result;
  if (!model.state)
    return result;
  const detail::ModelState &state = *model.state;
  if (!state.claim.eval)
    return result;

  std::vector<std::vector<ConcreteValue>> candidateSets;
  candidateSets.reserve(model.params.size());
  for (const Param &parameter : model.params) {
    std::vector<ConcreteValue> candidates;
    candidatesFor(state, *parameter.type, candidates);
    if (candidates.empty()) {
      result.budgetExhausted = true;
      return result;
    }
    candidateSets.push_back(std::move(candidates));
  }

  std::vector<ConcreteValue> current(model.params.size());
  unsigned visited = 0;
  bool exhausted = false;

  std::function<void(size_t)> enumerate = [&](size_t index) {
    if (result.found || exhausted)
      return;
    if (index == candidateSets.size()) {
      if (visited++ >= budget) {
        exhausted = true;
        return;
      }
      // The declared input domain (machine integer ranges).
      for (size_t param = 0; param < current.size(); ++param) {
        const detail::ParamRange &range = state.paramRanges[param];
        if (!range.hasRange)
          continue;
        if (current[param].i < range.lo || current[param].i > range.hi)
          return;
      }
      detail::gCurrentArgs = &current;
      for (const detail::Term &condition : state.conditions) {
        ConcreteValue value = condition.eval ? condition.eval->run()
                                             : ConcreteValue{};
        if (!value.defined || !value.b) {
          detail::gCurrentArgs = nullptr;
          return; // outside the entry conditions
        }
      }
      for (size_t obligation = 0; obligation < state.obligations.size();
           ++obligation) {
        if (static_cast<int>(obligation) == targetObligation)
          continue; // the obligation being falsified
        const detail::Term &term = state.obligations[obligation];
        ConcreteValue value = term.eval ? term.eval->run() : ConcreteValue{};
        if (!value.defined || !value.b) {
          detail::gCurrentArgs = nullptr;
          if (!result.hasDomainWitness) {
            result.hasDomainWitness = true;
            result.domainWitnessArgs = current;
            result.domainWitnessReason =
                value.defined ? "definedness obligation is false"
                              : value.undefReason;
            result.domainWitnessLoc =
                value.defined ? state.obligationLocs[obligation]
                              : value.undefLoc;
          }
          return; // undefined behaviour is not a program behaviour
        }
      }
      if (!result.pathReachable) {
        result.pathReachable = true;
        result.reachableArgs = current;
      }
      if (targetObligation >= 0) {
        // The input satisfies the path hypotheses and every other obligation;
        // it is a witness when it falsifies the targeted contract clause.
        const detail::Term &target = state.obligations[targetObligation];
        ConcreteValue value =
            target.eval ? target.eval->run() : ConcreteValue{};
        detail::gCurrentArgs = nullptr;
        if (value.defined && !value.b) {
          result.found = true;
          result.args = current;
          result.reason = "the on_reject contract clause is false";
        }
        return;
      }
      ConcreteValue claim = state.claim.eval->run();
      detail::gCurrentArgs = nullptr;
      if (!claim.defined) {
        if (!result.hasDomainWitness) {
          result.hasDomainWitness = true;
          result.domainWitnessArgs = current;
          result.domainWitnessReason = claim.undefReason;
          result.domainWitnessLoc = claim.undefLoc;
        }
        return;
      }
      if (!claim.b) {
        result.found = true;
        result.args = current;
        result.reason = "predicate is false at the observation point";
      }
      return;
    }
    for (const ConcreteValue &candidate : candidateSets[index]) {
      current[index] = candidate;
      enumerate(index + 1);
      if (result.found || exhausted)
        return;
    }
  };

  if (!candidateSets.empty())
    enumerate(0);
  else {
    // No parameters: evaluate the closed claim once.
    detail::gCurrentArgs = &current;
    bool closedHolds = true;
    for (const detail::Term &condition : state.conditions) {
      ConcreteValue value =
          condition.eval ? condition.eval->run() : ConcreteValue{};
      if (!value.defined || !value.b)
        closedHolds = false;
    }
    result.pathReachable = closedHolds;
    ConcreteValue claim = state.claim.eval->run();
    detail::gCurrentArgs = nullptr;
    if (claim.defined && !claim.b) {
      result.found = true;
      result.reason = "predicate is false at the observation point";
    }
  }
  result.budgetExhausted = exhausted;
  result.exploredStates = visited;
  return result;
}

} // namespace veryveri::lean

//===- Types.h - C++ types mapped onto the shared vv types ---------------===//
//
// The C++ frontend has one job: turn a verification test translation unit into
// the shared `vv` dialect (core/ir/VeryVeriOps.td, VeryVeriTypes.td) without
// executing anything.  This file owns the type half of that translation.
//
// Two rules come straight from the design:
//
//  * C++ `int`/`long`/... are *fixed-width*, while `!vv.int` is the
//    mathematical integer.  Mapping one onto the other is only sound on the
//    no-overflow domain, so an `Int` remembers the source width and the
//    lowering emits a domain obligation for every arithmetic operation
//    (DESIGN §5.1: "默认语义下的有符号溢出产生定义域义务").
//  * A type the frontend cannot represent never becomes a guess.  It becomes
//    `!vv.opaque<...>` (a value whose representation the core does not model)
//    or `!vv.unknown` (a failed inference), and the caller records the gap
//    (DESIGN §5.2).
//
//===----------------------------------------------------------------------===//

#ifndef VERYVERI_CC_TYPES_H
#define VERYVERI_CC_TYPES_H

#include "clang/AST/Decl.h"
#include "clang/AST/Type.h"
#include "llvm/ADT/StringMap.h"

#include <map>
#include <memory>
#include <string>
#include <vector>

namespace veryveri_cc {

/// One type in the shared dialect.
///
/// `text` is the printed form and is the identity used everywhere else: two
/// values have the same type exactly when the core would parse the same type.
/// Record schemas are carried inline because `vv.field` and `vv.construct` are
/// checked structurally (VeryVeriOps.cpp).
class VVType {
public:
  enum class Kind {
    Void,
    Bool,    // i1
    Int,     // !vv.int (mathematical), with a fixed-width source type
    String,  // !vv.string
    Record,  // !vv.record<...>
    Opaque,  // !vv.opaque<tag>
    Seq,     // !vv.seq<T>
    Unknown  // !vv.unknown
  };

  Kind kind = Kind::Unknown;
  std::string text = "!vv.unknown";
  /// Field order of a record schema, in source declaration order.
  std::vector<std::pair<std::string, VVType>> fields;
  /// Source width of an `Int` in bits; 0 when not a C++ integer.
  unsigned bits = 0;
  bool isSigned = true;
  /// Element type of a `Seq`; null for every other kind.
  std::shared_ptr<VVType> element;

  bool isVoid() const { return kind == Kind::Void; }
  bool isString() const { return kind == Kind::String; }
  bool isInt() const { return kind == Kind::Int; }
  bool isBool() const { return kind == Kind::Bool; }
  bool isRecord() const { return kind == Kind::Record; }
  bool isSeq() const { return kind == Kind::Seq; }
  bool isUnknown() const { return kind == Kind::Unknown; }

  /// True when the value takes part in the analysed slice.  `Opaque` and
  /// `Unknown` values are still valid IR; they just cannot be operated on, and
  /// the lowering turns any such use into a recorded gap.
  bool isAnalysable() const {
    return kind == Kind::Bool || kind == Kind::Int || kind == Kind::String ||
           kind == Kind::Record || kind == Kind::Seq;
  }

  /// Field type by name, or null when the record has no such field.
  const VVType *fieldType(llvm::StringRef name) const {
    for (const auto &entry : fields)
      if (entry.first == name)
        return &entry.second;
    return nullptr;
  }

  static VVType voidType();
  static VVType boolType();
  static VVType intType(unsigned bits, bool isSigned);
  static VVType stringType();
  static VVType recordType(std::vector<std::pair<std::string, VVType>> fields);
  static VVType seqType(const VVType &element);
  static VVType opaqueType(llvm::StringRef tag);
  static VVType unknownType();
  static VVType snapshotType(const VVType &element);

  /// Widest and narrowest value of the source integer type.  Used for the
  /// signed-overflow domain obligation; only meaningful when `kind == Int`.
  long long minValue() const;
  long long maxValue() const;
};

/// A type plus the reason it could not be represented, so the lowering can
/// record a gap instead of silently narrowing the analysis.
struct MappedType {
  VVType type;
  /// Empty when the type is fully represented; otherwise the reason the
  /// lowering must record as a coverage gap.
  std::string gap;
};

/// Maps `clang::QualType` onto `VVType`.
///
/// The mapper is per-translation-unit because record schemas are resolved
/// through the AST context and memoised.  Recursive records are cut with
/// `!vv.opaque` instead of expanding the schema forever, which keeps the
/// module finite while still printing a name a reader can follow.
class TypeMapper {
public:
  explicit TypeMapper(clang::ASTContext &context) : context_(context) {}

  MappedType map(clang::QualType type);

  /// Mapped type of a parameter, as used for a `func.func` argument.
  MappedType mapParameter(const clang::ParmVarDecl *parameter);

  /// Human-readable domain condition implied by a parameter list, recorded as
  /// the function's `vv.domain` attribute (the driver reports it as the
  /// claim's scope).
  std::string domainOf(llvm::ArrayRef<const clang::ParmVarDecl *> parameters);

private:
  MappedType mapRecord(clang::RecordDecl *record, unsigned depth);
  MappedType mapEnum(clang::EnumDecl *enumeration);
  std::string describe(clang::QualType type) const;

  clang::ASTContext &context_;
  llvm::StringMap<MappedType> cache_;
  /// Records currently being expanded; a field that refers back to one of them
  /// becomes opaque instead of recursing.
  std::vector<const clang::RecordDecl *> expanding_;
};

/// Renders an MLIR string literal: only printable ASCII survives verbatim.
std::string mlirString(llvm::StringRef text);

} // namespace veryveri_cc

#endif // VERYVERI_CC_TYPES_H

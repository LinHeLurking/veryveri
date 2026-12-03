#include "Types.h"

#include "clang/AST/DeclTemplate.h"

#include "clang/AST/ASTContext.h"
#include "clang/AST/DeclCXX.h"
#include "clang/Basic/CharInfo.h"

#include "llvm/ADT/SmallString.h"
#include "llvm/ADT/StringExtras.h"

#include <cstdio>

using namespace clang;
using namespace veryveri_cc;

//===----------------------------------------------------------------------===//
// VVType
//===----------------------------------------------------------------------===//

VVType VVType::voidType() {
  VVType type;
  type.kind = Kind::Void;
  type.text.clear();
  return type;
}

VVType VVType::boolType() {
  VVType type;
  type.kind = Kind::Bool;
  type.text = "i1";
  return type;
}

VVType VVType::intType(unsigned bits, bool isSigned) {
  VVType type;
  type.kind = Kind::Int;
  type.text = "!vv.int";
  type.bits = bits;
  type.isSigned = isSigned;
  return type;
}

VVType VVType::stringType() {
  VVType type;
  type.kind = Kind::String;
  type.text = "!vv.string";
  return type;
}

VVType VVType::recordType(std::vector<std::pair<std::string, VVType>> fields) {
  VVType type;
  type.kind = Kind::Record;
  std::string rendered;
  for (const auto &entry : fields) {
    if (!rendered.empty())
      rendered += ", ";
    rendered += entry.first + ": " + entry.second.text;
  }
  type.text = "!vv.record<" + rendered + ">";
  type.fields = std::move(fields);
  return type;
}

VVType VVType::opaqueType(llvm::StringRef tag) {
  VVType type;
  type.kind = Kind::Opaque;
  type.text = "!vv.opaque<" + mlirString(tag) + ">";
  return type;
}

VVType VVType::unknownType() {
  VVType type;
  type.kind = Kind::Unknown;
  type.text = "!vv.unknown";
  return type;
}

VVType VVType::snapshotType(const VVType &element) {
  VVType type;
  type.kind = Kind::Opaque;
  type.text = "!vv.snapshot<" + element.text + ">";
  return type;
}

long long VVType::minValue() const {
  if (bits == 0)
    return LLONG_MIN / 2;
  if (!isSigned)
    return 0;
  if (bits >= 64)
    return LLONG_MIN;
  return -(1LL << (bits - 1));
}

long long VVType::maxValue() const {
  if (bits == 0)
    return LLONG_MAX / 2;
  if (!isSigned)
    return bits >= 64 ? LLONG_MAX : (1LL << bits) - 1;
  if (bits >= 64)
    return LLONG_MAX;
  return (1LL << (bits - 1)) - 1;
}

//===----------------------------------------------------------------------===//
// MLIR string literals
//===----------------------------------------------------------------------===//

std::string veryveri_cc::mlirString(llvm::StringRef text) {
  std::string out = "\"";
  for (unsigned char byte : text.bytes()) {
    switch (byte) {
    case '"':
      out += "\\\"";
      break;
    case '\\':
      out += "\\\\";
      break;
    case '\n':
      out += "\\0A";
      break;
    case '\t':
      out += "\\09";
      break;
    default:
      if (byte >= 0x20 && byte < 0x7F) {
        out += static_cast<char>(byte);
      } else {
        char escape[8];
        std::snprintf(escape, sizeof(escape), "\\%02X", byte);
        out += escape;
      }
      break;
    }
  }
  out += "\"";
  return out;
}

//===----------------------------------------------------------------------===//
// TypeMapper
//===----------------------------------------------------------------------===//

VVType VVType::seqType(const VVType &element) {
  VVType type;
  type.kind = Kind::Seq;
  type.element = std::make_shared<VVType>(element);
  type.text = "!vv.seq<" + element.text + ">";
  return type;
}

std::string TypeMapper::describe(QualType type) const {
  return type.getAsString();
}

MappedType TypeMapper::map(QualType type) {
  if (type.isNull())
    return {VVType::unknownType(), "missing type"};

  QualType canonical = type.getCanonicalType();
  std::string key = canonical.getAsString();
  auto cached = cache_.find(key);
  if (cached != cache_.end())
    return cached->getValue();

  MappedType mapped;

  // References and pointers carry an identity the core does not model; the
  // value is kept as opaque so a use is a recorded gap rather than a guess.
  if (type->isReferenceType() || type->isPointerType()) {
    mapped.type = VVType::opaqueType(describe(type));
    mapped.gap = "pointer or reference type `" + describe(type) +
                 "` is not modelled (aliasing and lifetime are out of scope)";
    cache_[key] = mapped;
    return mapped;
  }
  if (type->isArrayType() || type->isFunctionType() || type->isMemberPointerType()) {
    mapped.type = VVType::opaqueType(describe(type));
    mapped.gap = "type `" + describe(type) + "` is not modelled";
    cache_[key] = mapped;
    return mapped;
  }

  if (type->isVoidType()) {
    mapped.type = VVType::voidType();
    cache_[key] = mapped;
    return mapped;
  }

  if (const auto *builtin = dyn_cast<BuiltinType>(canonical)) {
    switch (builtin->getKind()) {
    case BuiltinType::Bool:
      mapped.type = VVType::boolType();
      break;
    case BuiltinType::Char_S:
    case BuiltinType::SChar:
    case BuiltinType::UChar:
    case BuiltinType::Char_U:
    case BuiltinType::Short:
    case BuiltinType::UShort:
    case BuiltinType::Int:
    case BuiltinType::UInt:
    case BuiltinType::Long:
    case BuiltinType::ULong:
    case BuiltinType::LongLong:
    case BuiltinType::ULongLong:
    case BuiltinType::WChar_S:
    case BuiltinType::WChar_U: {
      bool isSigned = builtin->isSignedInteger() ||
                      builtin->getKind() == BuiltinType::Char_S;
      unsigned width = context_.getIntWidth(canonical);
      mapped.type = VVType::intType(width, isSigned);
      if (!isSigned)
        mapped.gap = "unsigned integer `" + describe(type) +
                     "` needs modular arithmetic, which the core does not "
                     "express yet; values are analysed with mathematical "
                     "integer semantics and this gap taints the claims";
      break;
    }
    case BuiltinType::Float:
    case BuiltinType::Double:
    case BuiltinType::LongDouble:
    case BuiltinType::Float16:
    case BuiltinType::Half:
    case BuiltinType::BFloat16:
      mapped.type = VVType::opaqueType(describe(type));
      mapped.gap = "floating-point value `" + describe(type) +
                   "` is not modelled (target NaN semantics are not lowered)";
      break;
    default:
      mapped.type = VVType::opaqueType(describe(type));
      mapped.gap = "builtin type `" + describe(type) + "` is not modelled";
      break;
    }
    cache_[key] = mapped;
    return mapped;
  }

  if (const auto *enumeration = dyn_cast<EnumType>(canonical)) {
    mapped = mapEnum(enumeration->getDecl());
    cache_[key] = mapped;
    return mapped;
  }

  if (const auto *record = dyn_cast<RecordType>(canonical)) {
    mapped = mapRecord(record->getDecl(), /*depth=*/0);
    cache_[key] = mapped;
    return mapped;
  }

  if (isa<AutoType>(canonical)) {
    mapped.type = VVType::unknownType();
    mapped.gap = "deduced type `auto` could not be resolved";
    cache_[key] = mapped;
    return mapped;
  }

  mapped.type = VVType::opaqueType(describe(type));
  mapped.gap = "type `" + describe(type) + "` is not modelled";
  cache_[key] = mapped;
  return mapped;
}

MappedType TypeMapper::mapEnum(EnumDecl *enumeration) {
  MappedType mapped;
  QualType underlying = enumeration->getIntegerType();
  unsigned width = underlying.isNull() ? 32 : context_.getIntWidth(underlying);
  bool isSigned = underlying.isNull() || underlying->isSignedIntegerType();
  // Enumerators are constants, so an enum is representable as `!vv.int`; a
  // reader of the module needs to know that the integer here stands for a
  // finite set of names, which the frontend's `vv.domain` text says.
  mapped.type = VVType::intType(width, isSigned);
  return mapped;
}

MappedType TypeMapper::mapRecord(RecordDecl *record, unsigned depth) {
  MappedType mapped;
  record = record->getDefinition();
  if (!record) {
    mapped.type = VVType::opaqueType("incomplete");
    mapped.gap = "record type with no visible definition";
    return mapped;
  }

  // `std::string` is the one standard-library type the first version models:
  // the design uses string statuses and identifiers in both frontends and
  // `!vv.string` has the same immutable meaning.
  const std::string qualified = record->getQualifiedNameAsString();
  // `llvm::StringRef` is a view over characters, exactly like `string_view`;
  // the core models strings as immutable values, so the view is the value.
  if (llvm::StringRef(qualified) == "llvm::StringRef") {
    mapped.type = VVType::stringType();
    return mapped;
  }
  if (llvm::StringRef(qualified).contains("basic_string") ||
      llvm::StringRef(qualified).contains("string_view")) {
    mapped.type = VVType::stringType();
    return mapped;
  }
  // `std::vector<T>` is a sequence value (DESIGN: sequences are values, a
  // mutation through an alias is a gap the lowering reports).  It has to be
  // recognised before the inheritance check: libstdc++'s vector derives from
  // its storage base.
  if (qualified == "std::vector") {
    if (const auto *specialisation =
            dyn_cast<ClassTemplateSpecializationDecl>(record)) {
      const auto &arguments = specialisation->getTemplateArgs();
      if (arguments.size() > 0 &&
          arguments[0].getKind() == TemplateArgument::Type) {
        MappedType element = map(arguments[0].getAsType());
        if (element.gap.empty() && element.type.isAnalysable()) {
          mapped.type = VVType::seqType(element.type);
          return mapped;
        }
        mapped.type = VVType::opaqueType(qualified);
        mapped.gap = "`std::vector` element type: " +
                     (element.gap.empty() ? std::string("not modelled")
                                          : element.gap);
        return mapped;
      }
    }
    mapped.type = VVType::opaqueType(qualified);
    mapped.gap = "`std::vector` with an unresolved element type";
    return mapped;
  }
  if (qualified == "std::nullptr_t") {
    mapped.type = VVType::opaqueType(qualified);
    mapped.gap = "nullptr has no modelled representation";
    return mapped;
  }

  if (llvm::is_contained(expanding_, record)) {
    mapped.type = VVType::opaqueType(qualified);
    mapped.gap = "recursive record `" + qualified +
                 "` is not modelled nominally";
    return mapped;
  }
  if (depth > 8) {
    mapped.type = VVType::opaqueType(qualified);
    mapped.gap = "record `" + qualified + "` nests too deeply to model";
    return mapped;
  }
  if (record->isUnion()) {
    mapped.type = VVType::opaqueType(qualified);
    mapped.gap = "union `" + qualified + "` is not modelled";
    return mapped;
  }
  const auto *asCxx = dyn_cast<CXXRecordDecl>(record);
  if (asCxx && !asCxx->bases().empty()) {
    mapped.type = VVType::opaqueType(qualified);
    mapped.gap = "record `" + qualified +
                 "` uses inheritance, which the core does not model";
    return mapped;
  }

  expanding_.push_back(record);
  std::vector<std::pair<std::string, VVType>> fields;
  std::string gap;
  for (const FieldDecl *field : record->fields()) {
    if (!gap.empty())
      break;
    if (field->isBitField()) {
      gap = "bit-field `" + field->getNameAsString() + "` in `" +
            qualified + "` is not modelled";
      break;
    }
    if (field->getName().empty()) {
      gap = "anonymous field in `" + qualified + "` is not modelled";
      break;
    }
    MappedType fieldType = map(field->getType());
    if (!fieldType.gap.empty()) {
      gap = "field `" + field->getNameAsString() + "` of `" + qualified +
            "`: " + fieldType.gap;
      break;
    }
    fields.emplace_back(field->getNameAsString(), std::move(fieldType.type));
  }
  expanding_.pop_back();

  if (!gap.empty()) {
    mapped.type = VVType::opaqueType(qualified);
    mapped.gap = gap;
    return mapped;
  }
  if (fields.empty()) {
    // An empty struct has no state to observe; a record with no fields would
    // print as an empty record, which reads as a modelling mistake.
    mapped.type = VVType::opaqueType(qualified);
    mapped.gap = "record `" + qualified + "` has no data members";
    return mapped;
  }
  mapped.type = VVType::recordType(std::move(fields));
  return mapped;
}

MappedType TypeMapper::mapParameter(const ParmVarDecl *parameter) {
  // A `const T &` or `T &&` parameter of a modelled value type is passed as the
  // value: the callee cannot change the caller's object through it.  A
  // non-const lvalue reference stays a gap, because the write would have to
  // reach the caller.
  QualType declared = parameter->getType();
  if (const auto *reference = declared->getAs<ReferenceType>()) {
    QualType pointee = reference->getPointeeType();
    bool readOnly = (reference->isLValueReferenceType() &&
                     pointee.isConstQualified() && !pointee.isVolatileQualified()) ||
                    reference->isRValueReferenceType();
    if (readOnly) {
      MappedType value = map(pointee.getUnqualifiedType());
      if (value.gap.empty() && value.type.isAnalysable())
        return value;
    }
  }
  MappedType mapped = map(parameter->getType());
  if (!mapped.gap.empty())
    mapped.gap = "parameter `" + parameter->getNameAsString() + "`: " + mapped.gap;
  return mapped;
}

std::string TypeMapper::domainOf(
    llvm::ArrayRef<const ParmVarDecl *> parameters) {
  if (parameters.empty())
    return "no parameters";
  std::string domain;
  for (const ParmVarDecl *parameter : parameters) {
    if (!domain.empty())
      domain += "; ";
    QualType type = parameter->getType();
    domain += parameter->getNameAsString();
    domain += ": ";
    MappedType mapped = mapParameter(parameter);
    domain += type.getAsString();
    if (mapped.type.isInt()) {
      domain += mapped.type.isSigned ? " (signed " : " (unsigned ";
      domain += llvm::utostr(mapped.type.bits) + "-bit, as `!vv.int`)";
    } else if (mapped.type.isRecord()) {
      domain += " (";
      for (size_t index = 0; index < mapped.type.fields.size(); ++index) {
        if (index != 0)
          domain += ", ";
        domain += mapped.type.fields[index].first + ": " +
                  mapped.type.fields[index].second.text;
      }
      domain += ")";
    } else {
      domain += " (as `" + mapped.type.text + "`)";
    }
    if (!mapped.gap.empty())
      domain += " [gap: " + mapped.gap + "]";
  }
  return domain;
}

//===- VeryVeriTypes.cpp - VeryVeri type definitions ---------------------===//

#include "core/ir/VeryVeriTypes.h"

#include "core/ir/VeryVeriDialect.h"
#include "mlir/IR/Builders.h"
#include "mlir/IR/DialectImplementation.h"
#include "llvm/ADT/STLExtras.h"
#include "llvm/ADT/StringExtras.h"
#include "llvm/ADT/StringSwitch.h"
#include "llvm/ADT/TypeSwitch.h"

using namespace mlir;
using namespace veryveri::vv;

#define GET_TYPEDEF_CLASSES
#include "core/ir/VeryVeriTypes.cpp.inc"

SmallVector<StringRef> veryveri::vv::getRecordFieldNames(RecordType type) {
  SmallVector<StringRef> names;
  type.getFieldNames().getValue().split(names, ',');
  return names;
}

Type RecordType::parse(AsmParser &parser) {
  if (parser.parseLess())
    return {};

  SmallVector<std::string> names;
  SmallVector<Type> types;

  if (succeeded(parser.parseOptionalGreater()))
    return RecordType::get(parser.getContext(),
                           StringAttr::get(parser.getContext(), ""), types);

  do {
    StringRef name;
    Type type;
    if (parser.parseKeyword(&name) || parser.parseColonType(type))
      return {};
    names.push_back(name.str());
    types.push_back(type);
  } while (succeeded(parser.parseOptionalComma()));

  if (parser.parseGreater())
    return {};

  return RecordType::get(parser.getContext(),
                         StringAttr::get(parser.getContext(),
                                         llvm::join(names, ",")),
                         types);
}

void RecordType::print(AsmPrinter &printer) const {
  SmallVector<StringRef> names;
  getFieldNames().getValue().split(names, ',');
  ArrayRef<Type> types = getFieldTypes();
  printer << '<';
  for (auto [index, type] : llvm::enumerate(types)) {
    if (index)
      printer << ", ";
    printer << names[index] << ": " << type;
  }
  printer << '>';
}

void VeryVeriDialect::registerTypes() {
  addTypes<
#define GET_TYPEDEF_LIST
#include "core/ir/VeryVeriTypes.cpp.inc"
      >();
}

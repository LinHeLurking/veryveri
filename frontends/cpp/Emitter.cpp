#include "Emitter.h"

#include "llvm/ADT/SmallVector.h"

using namespace veryveri_cc;

//===----------------------------------------------------------------------===//
// Loc
//===----------------------------------------------------------------------===//

std::string Loc::mlir() const {
  return "loc(" + mlirString(file) + ":" + std::to_string(line) + ":" +
         std::to_string(column) + ")";
}

std::string Loc::shortText() const { return file + ":" + std::to_string(line); }

//===----------------------------------------------------------------------===//
// FunctionEmitter
//===----------------------------------------------------------------------===//

FunctionEmitter::FunctionEmitter(std::string header, std::string attributes,
                                 Loc loc)
    : header_(std::move(header)), attributes_(std::move(attributes)),
      loc_(std::move(loc)) {
  blocks_.emplace_back();
}

std::string FunctionEmitter::fresh() {
  return "%" + std::to_string(counter_++);
}

std::string FunctionEmitter::label(llvm::StringRef prefix) {
  ++labelCounter_;
  return "^" + prefix.str() + std::to_string(labelCounter_);
}

void FunctionEmitter::line(llvm::StringRef text) {
  blocks_.back().lines.push_back(std::string(indent_ * 2, ' ') + text.str());
}

std::string FunctionEmitter::ssa(llvm::StringRef text) {
  std::string name = fresh();
  line(name + " = " + text.str());
  return name;
}

std::vector<std::string> FunctionEmitter::results(llvm::StringRef text,
                                                  unsigned count) {
  std::vector<std::string> names;
  std::string binding;
  for (unsigned index = 0; index < count; ++index) {
    names.push_back(fresh());
    if (index != 0)
      binding += ", ";
    binding += names.back();
  }
  if (count > 1)
    binding += ":" + std::to_string(count);
  line(binding + " = " + text.str());
  return names;
}

void FunctionEmitter::op(llvm::StringRef text) { line(text); }

void FunctionEmitter::beginBlock(
    llvm::StringRef labelText,
    llvm::ArrayRef<std::pair<std::string, std::string>> arguments) {
  Block block;
  block.labelText = labelText.str() + "(";
  for (size_t index = 0; index < arguments.size(); ++index) {
    if (index != 0)
      block.labelText += ", ";
    block.labelText += arguments[index].first + ": " + arguments[index].second;
  }
  block.labelText += ")";
  blocks_.push_back(std::move(block));
  terminated_ = false;
  indent_ = 2;
}

void FunctionEmitter::openRegion(llvm::StringRef header) {
  line(header.str() + " {");
  ++indent_;
}

std::string FunctionEmitter::openValueRegion(llvm::StringRef header) {
  std::string name = fresh();
  openRegion(name + " = " + header.str());
  return name;
}

void FunctionEmitter::openElse() {
  --indent_;
  line("} else {");
  ++indent_;
}

void FunctionEmitter::closeRegion(Loc loc) {
  --indent_;
  line("} " + loc.mlir());
}

std::string FunctionEmitter::render() {
  std::string text = header_;
  if (!attributes_.empty())
    text += " attributes {" + attributes_ + "}";
  text += " {\n";
  bool first = true;
  for (const Block &block : blocks_) {
    if (!block.labelText.empty()) {
      text += "  " + block.labelText + ":\n";
    } else if (!first) {
      // A block always gets a label; the entry block stays implicit.
      text += "  ^bb" + std::to_string(1000 + blocks_.size()) + ":\n";
    }
    first = false;
    for (const std::string &lineText : block.lines)
      text += lineText + "\n";
  }
  text += "}";
  if (!loc_.file.empty())
    text += " " + loc_.mlir();
  return text;
}

//===----------------------------------------------------------------------===//
// ModuleEmitter
//===----------------------------------------------------------------------===//

std::string ModuleEmitter::render() const {
  if (functions_.empty())
    return "module {\n}\n";
  std::string text = "module {\n";
  for (size_t index = 0; index < functions_.size(); ++index) {
    if (index != 0)
      text += "\n";
    llvm::SmallVector<llvm::StringRef, 64> lines;
    llvm::StringRef(functions_[index]).split(lines, '\n');
    for (llvm::StringRef lineText : lines) {
      if (lineText.empty())
        text += "\n";
      else
        text += "  " + lineText.str() + "\n";
    }
  }
  text += "}\n";
  return text;
}

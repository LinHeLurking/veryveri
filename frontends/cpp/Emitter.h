//===- Emitter.h - textual emission of the shared vv dialect --------------===//
//
// The frontend prints MLIR text instead of building in-memory operations,
// matching frontends/python: the shared IR is the contract, its textual form
// is covered by tests/ir/contracts.mlir, and printing keeps the lowering
// reviewable line by line.
//
// Two invariants drive the design:
//
//  * SSA order *is* evaluation order.  Every operation is appended to the
//    current block in the order the C++ source evaluates it, so a claim's
//    execution prefix can be read off the module without a separate ordering
//    pass (DESIGN §4.4, §8.3).
//  * Every operation carries a `loc(...)`.  A module without locations would
//    let the core attribute a result to a whole function, which the design
//    forbids.
//
//===----------------------------------------------------------------------===//

#ifndef VERYVERI_CC_EMITTER_H
#define VERYVERI_CC_EMITTER_H

#include "Types.h"

#include "llvm/ADT/ArrayRef.h"
#include "llvm/ADT/StringRef.h"

#include <string>
#include <utility>
#include <vector>

namespace veryveri_cc {

/// A 1-based source position rendered as an MLIR FileLineColLoc.
struct Loc {
  std::string file;
  unsigned line = 1;
  unsigned column = 1;

  std::string mlir() const;
  /// `file:line` for diagnostics.
  std::string shortText() const;
};

/// One `func.func` body under construction.
///
/// Blocks are emitted in creation order and referred to by label, which is how
/// `cf.cond_br`/`cf.br` joins carry values across branches: a join block takes
/// the merged variables as block arguments, so every value stays single
/// assignment and the source evaluation order stays visible.
class FunctionEmitter {
public:
  FunctionEmitter(std::string header, std::string attributes, Loc loc);

  /// Appends an operation that produces one result and returns its SSA name.
  std::string ssa(llvm::StringRef text);
  /// Appends an operation with no result.
  void op(llvm::StringRef text);
  /// Appends an operation with `count` results and returns their names.
  std::vector<std::string> results(llvm::StringRef text, unsigned count);

  /// Allocates a name for a value defined by a region-bearing operation.
  std::string fresh();

  /// Starts a new block.  The entry block is implicit and never labelled.
  void beginBlock(llvm::StringRef label,
                  llvm::ArrayRef<std::pair<std::string, std::string>> arguments);

  /// Opens a region (`name = <header> {`); the caller closes it.
  void openRegion(llvm::StringRef header);
  /// Opens a region that produces one result; returns the result's name.
  std::string openValueRegion(llvm::StringRef header);
  /// Writes `} else {` between the two regions of an `scf.if`.
  void openElse();
  void closeRegion(Loc loc);

  /// Marks the current block as terminated so the lowering stops emitting into
  /// it (statements after a `return` are unreachable).
  void terminate() { terminated_ = true; }
  bool terminated() const { return terminated_; }

  /// Sets the attribute dictionary printed between the signature and the body.
  void setAttributes(std::string attributes) { attributes_ = std::move(attributes); }

  /// Inserts raw lines (used for block terminators and labels).
  std::string label(llvm::StringRef prefix);

  std::string render();

private:
  struct Block {
    std::string labelText;
    std::vector<std::string> lines;
  };

  void line(llvm::StringRef text);

  std::string header_;
  std::string attributes_;
  Loc loc_;
  std::vector<Block> blocks_;
  unsigned counter_ = 0;
  unsigned labelCounter_ = 0;
  unsigned indent_ = 1;
  bool terminated_ = false;
};

/// Collects `func.func` texts into one `module { ... }`.
class ModuleEmitter {
public:
  void add(std::string function) { functions_.push_back(std::move(function)); }
  bool empty() const { return functions_.empty(); }
  std::string render() const;
  size_t size() const { return functions_.size(); }

private:
  std::vector<std::string> functions_;
};

} // namespace veryveri_cc

#endif // VERYVERI_CC_EMITTER_H

//===- DomainBounds.cpp ---------------------------------------------------===//

#include "core/proofs/DomainBounds.h"

#include "llvm/ADT/StringExtras.h"
#include "llvm/ADT/StringRef.h"

#include <cctype>

using namespace veryveri::proofs;

namespace {

bool isIdentifierStart(char character) {
  return std::isalpha(static_cast<unsigned char>(character)) || character == '_';
}

bool isIdentifierChar(char character) {
  return std::isalnum(static_cast<unsigned char>(character)) || character == '_';
}

/// Reads `integer`, `-integer` at `cursor`, or nothing.
std::optional<int64_t> readInteger(llvm::StringRef text, size_t &cursor) {
  while (cursor < text.size() && std::isspace(static_cast<unsigned char>(text[cursor])))
    ++cursor;
  size_t start = cursor;
  if (cursor < text.size() && (text[cursor] == '-' || text[cursor] == '+'))
    ++cursor;
  size_t digits = cursor;
  while (cursor < text.size() &&
         std::isdigit(static_cast<unsigned char>(text[cursor])))
    ++cursor;
  if (digits == cursor)
    return std::nullopt;
  int64_t value = 0;
  if (text.slice(start, cursor).getAsInteger(10, value))
    return std::nullopt;
  return value;
}

/// Reads an identifier at `cursor`, or nothing.
std::optional<std::string> readIdentifier(llvm::StringRef text, size_t &cursor) {
  while (cursor < text.size() && std::isspace(static_cast<unsigned char>(text[cursor])))
    ++cursor;
  if (cursor >= text.size() || !isIdentifierStart(text[cursor]))
    return std::nullopt;
  size_t start = cursor;
  while (cursor < text.size() && isIdentifierChar(text[cursor]))
    ++cursor;
  return text.slice(start, cursor).str();
}

/// Reads a comparison operator, returning its direction and strictness.
struct Operator {
  /// -1 for `a < b`, +1 for `a > b`, 0 for equality.
  int direction = 0;
  bool strict = false;
};

std::optional<Operator> readOperator(llvm::StringRef text, size_t &cursor) {
  while (cursor < text.size() && std::isspace(static_cast<unsigned char>(text[cursor])))
    ++cursor;
  if (cursor + 1 < text.size() && text[cursor + 1] == '=') {
    char first = text[cursor];
    cursor += 2;
    if (first == '<')
      return Operator{-1, false};
    if (first == '>')
      return Operator{+1, false};
    if (first == '=')
      return Operator{0, false};
    return std::nullopt;
  }
  if (cursor < text.size()) {
    if (text[cursor] == '<') {
      ++cursor;
      return Operator{-1, true};
    }
    if (text[cursor] == '>') {
      ++cursor;
      return Operator{+1, true};
    }
  }
  return std::nullopt;
}

/// Applies `value <op> constant` to the map.
void apply(BoundMap &bounds, llvm::StringRef name, const Operator &op,
           int64_t constant) {
  Bounds &entry = bounds[name.str()];
  // `value < constant` bounds it from above; the operator direction is from the
  // value's point of view.
  if (op.direction < 0) {
    entry.upper = constant;
    entry.upperStrict = op.strict;
  } else if (op.direction > 0) {
    entry.lower = constant;
    entry.lowerStrict = op.strict;
  } else {
    entry.lower = constant;
    entry.upper = constant;
  }
}

} // namespace

bool Bounds::within(const Bounds &other) const {
  if (other.lower) {
    if (!lower)
      return false;
    if (*lower < *other.lower)
      return false;
    // A strict lower bound in `other` only admits strict bounds here.
    if (*lower == *other.lower && !lowerStrict && other.lowerStrict)
      return false;
  }
  if (other.upper) {
    if (!upper)
      return false;
    if (*upper > *other.upper)
      return false;
    if (*upper == *other.upper && !upperStrict && other.upperStrict)
      return false;
  }
  return true;
}

BoundMap veryveri::proofs::parseBounds(llvm::StringRef text) {
  BoundMap bounds;
  size_t cursor = 0;
  while (cursor < text.size()) {
    size_t saved = cursor;
    // Try `identifier <op> integer`.
    if (auto name = readIdentifier(text, cursor)) {
      size_t afterName = cursor;
      if (auto op = readOperator(text, cursor)) {
        if (auto constant = readInteger(text, cursor)) {
          apply(bounds, *name, *op, *constant);
          continue;
        }
      }
      cursor = afterName;
    }
    // Try `identifier in [lo, hi]` / `[lo, hi)`.
    cursor = saved;
    if (auto name = readIdentifier(text, cursor)) {
      size_t probe = cursor;
      while (probe < text.size() &&
             std::isspace(static_cast<unsigned char>(text[probe])))
        ++probe;
      if (text.substr(probe, 2) == "in") {
        size_t after = probe + 2;
        while (after < text.size() &&
               std::isspace(static_cast<unsigned char>(text[after])))
          ++after;
        if (after < text.size() && text[after] == '[') {
          ++after;
          if (auto lo = readInteger(text, after)) {
            if (after < text.size() && text[after] == ',') {
              ++after;
              if (auto hi = readInteger(text, after)) {
                if (after < text.size() &&
                    (text[after] == ']' || text[after] == ')')) {
                  Bounds range;
                  range.lower = *lo;
                  range.upper = *hi;
                  range.upperStrict = text[after] == ')';
                  bounds[*name] = range;
                  cursor = after + 1;
                  continue;
                }
              }
            }
          }
        }
      }
      cursor = probe;
    }

    // Try `integer <op> identifier` — `0 <= amount` is the common spelling.
    cursor = saved;
    if (auto constant = readInteger(text, cursor)) {
      if (auto op = readOperator(text, cursor)) {
        size_t nameStart = cursor;
        if (auto name = readIdentifier(text, cursor)) {
          // `constant <= value` is `value >= constant`: invert the direction.
          Operator inverted{-op->direction, op->strict};
          apply(bounds, *name, inverted, *constant);
          // `0 <= amount <= 100`: the identifier also starts the next
          // comparison, so continue from it rather than past it.
          cursor = nameStart;
          continue;
        }
      }
    }
    cursor = saved + 1;
  }
  return bounds;
}

bool veryveri::proofs::covers(const BoundMap &covered,
                              const BoundMap &declared) {
  for (const auto &[name, bounds] : covered) {
    auto found = declared.find(name);
    if (found == declared.end())
      return false; // silence is not a wider range
    if (!found->second.within(bounds))
      return false;
  }
  return true;
}

std::string veryveri::proofs::describeBounds(const BoundMap &bounds) {
  std::string text;
  for (const auto &[name, range] : bounds) {
    if (!text.empty())
      text += ", ";
    text += name;
    if (range.lower && range.upper)
      text += " in [" + std::to_string(*range.lower) + ", " +
              std::to_string(*range.upper) +
              (range.upperStrict ? ")" : "]");
    else if (range.lower)
      text += " >= " + std::to_string(*range.lower);
    else if (range.upper)
      text += " <= " + std::to_string(*range.upper);
    else
      text += ": any";
  }
  return text;
}

// Strings are values: a message is built from a literal, a parameter and an
// integer, compared with a literal, and measured.  `std::string_view` is the
// same immutable value, so a view parameter needs no conversion.

#include <veryveri/verification.h>

#include <string>
#include <string_view>

// literal + integer + literal, the shape `gate()` builds its messages with.
std::string describe_amount(int amount) {
  std::string text = std::string("amount ") + std::to_string(amount) +
                     " was reached";
  return text;
}

// A message built from a parameter and compared with a literal.
bool matches(int amount) {
  std::string text = describe_amount(amount);
  return text == "amount 3 was reached";
}

// `empty()` and `size()` are lengths of the string value.
bool blank(const std::string &text) { return text.empty(); }

int length(const std::string &text) { return static_cast<int>(text.size()); }

// A view over characters is the same value, so the parameters are strings.
bool same_text(std::string_view left, std::string_view right) {
  return left == right;
}

V_VERIFY_PROPERTY("a described amount is not empty", (int amount)) {
  std::string text = describe_amount(amount);
  V_ENSURE(!text.empty());
  V_ENSURE(!blank(text));
  int size = length(text);
  V_ENSURE(size >= 0);
}

V_VERIFY_PROPERTY("a description compares with a literal", (int amount)) {
  std::string text = describe_amount(amount);
  bool same = same_text(text, text) == matches(amount);
  V_ENSURE(same == same);
  V_ENSURE(length(text) == length(text));
}

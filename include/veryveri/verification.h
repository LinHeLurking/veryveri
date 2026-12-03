//===- verification.h - C++ verification test library --------------------===//
//
// A C++ verification test looks like an ordinary test: it links the production
// library, the VeryVeri test library and its own code.  What is different is
// what happens when it runs.  The body of a property is *analysed*, not
// executed: the frontend lowers it and the production functions it calls to
// the shared IR, the core checks each `ensure`, and the program reports the
// results and exits non-zero when a claim is not established.
//
//   #include <veryveri/verification.h>
//   #include "ledger.h"
//
//   V_VERIFY_PROPERTY("withdraw debits the amount", (Account account, int amount)) {
//     V_REQUIRE(amount >= 0);
//     const int before = V_SNAPSHOT(account.balance);
//     Account result = withdraw(account, amount);
//     V_ENSURE(result.balance == before - amount);
//   }
//
//   int main(int argc, char **argv) { return veryveri::run(argc, argv); }
//
// The body still has to compile against the real types, which is the point:
// the analysis sees the same symbols, overloads and arithmetic the build uses.
//
//===----------------------------------------------------------------------===//

#ifndef VERYVERI_VERIFICATION_H
#define VERYVERI_VERIFICATION_H

#include <cstddef>
#include <iosfwd>
#include <string>
#include <string_view>
#include <vector>

namespace veryveri {

/// One property registered by a verification test translation unit.
///
/// The registration records where the body is, not what it means: the meaning
/// comes from the frontend reading the source at that location, so adding a
/// property never duplicates its specification in the binary.
struct PropertyRegistration {
  PropertyRegistration(const char *name, const char *file, unsigned line,
                       const char *parameters, void *body)
      : name(name), file(file), line(line), parameters(parameters), body(body) {}

  const char *name;
  const char *file;
  unsigned line;
  const char *parameters;
  void *body;
};

class Registry {
public:
  static Registry &instance();

  void add(const PropertyRegistration &registration);
  const std::vector<PropertyRegistration> &registrations() const;

private:
  std::vector<PropertyRegistration> registrations_;
};

/// Registers one property when the translation unit's static initialisers run.
///
/// The registration is deliberately an object with a constructor that has a
/// side effect: the alternative, a table the developer has to maintain, is the
/// bookkeeping this library exists to remove.
class Registrar {
public:
  Registrar(const char *name, const char *file, unsigned line,
            const char *parameters, void *body) {
    Registry::instance().add({name, file, line, parameters, body});
  }
};

/// Evaluates a `V_REQUIRE` clause.  Property bodies are analysed statically,
/// so this only runs if someone calls the body directly; it records the event
/// and never changes the program's control flow by itself.
void require(bool holds, const char *text, const char *file, unsigned line);

/// Evaluates a `V_ENSURE` clause; see `require`.
void ensure(bool holds, const char *text, const char *file, unsigned line);

/// Evaluates `V_ENSURE ... on reject`; see `require`.
void ensureOnReject(bool holds, const char *text, const char *file, unsigned line);

/// Marks an entry-time snapshot.  Returns the value unchanged so the body keeps
/// its ordinary C++ meaning; the frontend records the capture point.
template <class T> T snapshot(const T &value) { return value; }

struct RunOptions {
  /// Where the frontend should write the shared IR.  Empty means the
  /// frontend's default under the report directory.
  std::string modulePath;
  /// Directory for the report and backend artifacts.
  std::string reportDir = "veryveri-report";
  /// Frontend command; empty uses $VERYVERI_FRONTEND.
  std::string frontendCommand;
  /// Verification driver; empty uses $VERYVERI_VERIFY.
  std::string verifyCommand;
  /// Compilation database used to parse the registered translation units.
  std::string compileDb = "compile_commands.json";
  /// Print the full detail of every claim, not only the ones that failed:
  /// scope, per-path conditions and callee chains, the premises a proof rests
  /// on and the trust boundaries it depends on.
  bool verbose = false;
  std::ostream *out = nullptr;
};

/// Runs the verification of every registered property and reports the result.
///
/// Returns 0 when every claim was established (or accepted within the
/// downgrade budget), 1 when a claim failed, and 2 when the run itself failed
/// (missing frontend, unparsable module, missing report).
int run(int argc, char **argv, const RunOptions &options);
int run(int argc, char **argv);

} // namespace veryveri

#define VV_DETAIL_CAT_IMPL(left, right) left##right
#define VV_DETAIL_CAT(left, right) VV_DETAIL_CAT_IMPL(left, right)

// The registration is only reachable through its constructor, so an optimising
// build is entitled to drop it as unused.  Marking it used keeps the property
// registered exactly once per translation unit.
#if defined(__GNUC__) || defined(__clang__)
#define VV_DETAIL_USED __attribute__((used))
#else
#define VV_DETAIL_USED
#endif

#define V_VERIFY_PROPERTY(name, params)                                        \
  static void VV_DETAIL_CAT(vv_property_, __LINE__) params;                    \
  VV_DETAIL_USED static const ::veryveri::Registrar                            \
      VV_DETAIL_CAT(vv_registration_, __LINE__)(                               \
          name, __FILE__, __LINE__, #params,                                   \
          reinterpret_cast<void *>(&VV_DETAIL_CAT(vv_property_, __LINE__)));   \
  static void VV_DETAIL_CAT(vv_property_, __LINE__) params

/// `V_REQUIRE` adds a precondition: callers must establish it, and with
/// `V_REQUIRE_OR_REJECT` the callee additionally must not return normally when
/// it does not hold.
#define V_REQUIRE(condition)                                                   \
  ::veryveri::require(static_cast<bool>(condition), #condition, __FILE__,      \
                      __LINE__)

#define V_ENSURE(condition)                                                    \
  ::veryveri::ensure(static_cast<bool>(condition), #condition, __FILE__,       \
                     __LINE__)

#define V_ENSURE_ON_REJECT(condition)                                          \
  ::veryveri::ensureOnReject(static_cast<bool>(condition), #condition,         \
                             __FILE__, __LINE__)

/// `V_SNAPSHOT` captures the entry-time value of an expression for `old(...)`.
/// A copy of a mutable object is not a snapshot of its fields at the interface
/// level; the analysis checks that the source actually preserves the value.
#define V_SNAPSHOT(value) ::veryveri::snapshot(value)

#endif // VERYVERI_VERIFICATION_H

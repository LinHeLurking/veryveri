//===- TaskIO.h - reading task JSON, writing result JSON -------*- C++ -*-===//
//
// The core owns `Task`/`BackendResult`; it can serialize both, but only the
// task side is parseable inside the core today (Task.h declares toJSON only).
// A backend has to read the task it was handed, so this file implements the
// inverse of `toJSON(const Task&)` exactly as core/verification/Task.cpp
// writes it.  Results are written with the core serializer so the schema can
// never drift between core and backend.
//
//===----------------------------------------------------------------------===//

#ifndef VERYVERI_BACKENDS_LEAN_TASKIO_H
#define VERYVERI_BACKENDS_LEAN_TASKIO_H

#include "core/verification/Result.h"
#include "core/verification/Task.h"

#include "llvm/Support/Error.h"

#include <string>

namespace veryveri::lean {

/// Reads a task file produced by `veryveri::verification::toJSON(Task)`.
llvm::Expected<verification::Task> readTask(llvm::StringRef path);

/// Writes a result file with the core's result serializer.
llvm::Error writeResult(llvm::StringRef path,
                        const verification::BackendResult &result);

/// FNV-1a over the file contents, labelled with the algorithm, matching the
/// digest convention the core uses for modules and sources.
llvm::Expected<std::string> digestOfFile(llvm::StringRef path);
std::string digestOf(llvm::StringRef data);

} // namespace veryveri::lean

#endif // VERYVERI_BACKENDS_LEAN_TASKIO_H

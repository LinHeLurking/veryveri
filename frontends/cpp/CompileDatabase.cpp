#include "CompileDatabase.h"

#include "clang/Tooling/JSONCompilationDatabase.h"

#include "llvm/Support/FileSystem.h"
#include "llvm/Support/Path.h"

#include "llvm/ADT/STLExtras.h"

#include <algorithm>

using namespace veryveri_cc;

namespace {

/// Arguments a source gets when the database does not list it.  `-std=c++17`
/// matches the language level the C++ test library documents, and the source's
/// own directory is on the include path because a test file includes its
/// production headers by relative name.
std::vector<std::string> defaultArguments(llvm::StringRef filePath,
                                          llvm::StringRef directory,
                                          llvm::ArrayRef<std::string> templateArgs) {
  std::vector<std::string> arguments;
  if (!templateArgs.empty()) {
    // The build already knows where the project's headers are; reusing the
    // include paths and language level of a listed source is a better default
    // than inventing flags, and it keeps the fallback honest about the fact
    // that the file is not part of the recorded build.
    arguments.push_back(templateArgs.front());
    for (size_t index = 1; index < templateArgs.size(); ++index) {
      llvm::StringRef argument = templateArgs[index];
      if (argument == "-c" || argument == "-o")
        break;
      if (argument == "-c" || argument == "-o" ||
          argument.ends_with(".cpp") || argument.ends_with(".cc") ||
          argument.ends_with(".cxx") || argument.ends_with(".c"))
        continue;
      arguments.push_back(argument.str());
    }
    if (!llvm::is_contained(arguments, "-fsyntax-only"))
      arguments.push_back("-fsyntax-only");
  } else {
    arguments = {"clang++", "-std=c++17", "-fsyntax-only"};
  }
  llvm::SmallString<256> file(filePath);
  llvm::SmallString<256> parent = llvm::sys::path::parent_path(file);
  if (!parent.empty())
    arguments.push_back("-I" + std::string(parent.str()));
  if (!directory.empty() && directory != parent.str())
    arguments.push_back("-I" + directory.str());
  arguments.push_back(std::string(filePath));
  return arguments;
}

} // namespace

FallbackCompilationDatabase::FallbackCompilationDatabase(
    std::unique_ptr<clang::tooling::CompilationDatabase> inner,
    std::string databaseDirectory)
    : inner_(std::move(inner)), directory_(std::move(databaseDirectory)) {
  if (!inner_)
    return;
  // Remember one recorded command as the template for unlisted sources.
  for (const clang::tooling::CompileCommand &command :
       inner_->getAllCompileCommands()) {
    if (command.CommandLine.empty())
      continue;
    templateArguments_ = command.CommandLine;
    break;
  }
}

clang::tooling::CompileCommand
FallbackCompilationDatabase::fallbackFor(llvm::StringRef filePath) const {
  clang::tooling::CompileCommand command;
  command.Directory = directory_;
  command.Filename = filePath.str();
  command.CommandLine = defaultArguments(filePath, directory_, templateArguments_);
  command.Heuristic = "the source is not listed in the compilation database";
  return command;
}

std::vector<clang::tooling::CompileCommand>
FallbackCompilationDatabase::getCompileCommands(llvm::StringRef filePath) const {
  std::vector<clang::tooling::CompileCommand> commands;
  if (inner_)
    commands = inner_->getCompileCommands(filePath);
  if (!commands.empty())
    return commands;
  clang::tooling::CompileCommand fallback = fallbackFor(filePath);
  std::string arguments;
  for (size_t index = 1; index < fallback.CommandLine.size(); ++index) {
    if (index > 1)
      arguments += " ";
    arguments += fallback.CommandLine[index];
  }
  warnings_.push_back("no compile command for " + filePath.str() +
                      "; parsed with the fallback arguments `" + arguments +
                      "` (the database's own include paths plus the source "
                      "directory)");
  commands.push_back(std::move(fallback));
  return commands;
}

std::vector<std::string> FallbackCompilationDatabase::getAllFiles() const {
  if (!inner_)
    return {};
  return inner_->getAllFiles();
}

std::vector<clang::tooling::CompileCommand>
FallbackCompilationDatabase::getAllCompileCommands() const {
  if (!inner_)
    return {};
  return inner_->getAllCompileCommands();
}

std::unique_ptr<FallbackCompilationDatabase>
FallbackCompilationDatabase::load(llvm::StringRef path, std::string &error,
                                  std::string &warning) {
  llvm::SmallString<256> databasePath(path);
  llvm::sys::fs::make_absolute(databasePath);
  llvm::SmallString<256> directory = llvm::sys::path::parent_path(databasePath);

  if (path.empty() || !llvm::sys::fs::exists(databasePath)) {
    warning = "compilation database " +
              (path.empty() ? std::string("<none>") : path.str()) +
              " was not found; every source uses the fallback arguments";
    return std::make_unique<FallbackCompilationDatabase>(nullptr,
                                                         directory.str().str());
  }

  std::string message;
  std::unique_ptr<clang::tooling::JSONCompilationDatabase> inner =
      clang::tooling::JSONCompilationDatabase::loadFromFile(
          databasePath, message,
          clang::tooling::JSONCommandLineSyntax::AutoDetect);
  if (!inner) {
    error = "cannot read " + databasePath.str().str() + ": " + message;
    return nullptr;
  }
  return std::make_unique<FallbackCompilationDatabase>(std::move(inner),
                                                       directory.str().str());
}

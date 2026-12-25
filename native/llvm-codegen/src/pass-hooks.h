#pragma once

#include "llvm/ADT/ArrayRef.h"
#include "llvm/ADT/StringRef.h"
#include "llvm/Plugins/PassPlugin.h"

#include <memory>
#include <optional>
#include <string>
#include <utility>
#include <vector>

namespace llvm {
class PassBuilder;
} // namespace llvm

namespace scriptc {

// Passes a caller adds to the optimization pipeline of one command.
//
// `--load-pass-plugin <file>` loads an LLVM pass plugin, the kind `opt
// -load-pass-plugin` takes: its registration callback runs on every
// PassBuilder the command creates. `--passes-ep <point>=<pipeline>` adds a
// textual pass pipeline at one of PassBuilder's extension points, named as
// `opt -passes-ep-<point>` names them. The pipeline may name LLVM's own
// passes and the ones a loaded plugin registers.
struct PassHookOptions {
  std::vector<std::string> Plugins;
  // Extension point, then pipeline text, in command-line order.
  std::vector<std::pair<std::string, std::string>> Pipelines;

  bool empty() const { return Plugins.empty() && Pipelines.empty(); }
  // Adds `--passes-ep`'s value; false when it is not `<point>=<pipeline>`
  // with a known point and a pipeline.
  bool addPipeline(llvm::StringRef Value);
};

// The extension points `--passes-ep` accepts, comma-separated.
extern const llvm::StringRef PassExtensionPoints;

// Whether this build of the helper can load pass plugins: a fully static
// executable cannot load a shared library.
bool supportsPassPlugins();

struct PassHookFailure {
  std::string Code;
  std::string Message;
};

// The loaded plugins and checked pipelines of one command.
class PassHooks {
public:
  // Loads every plugin and parses every pipeline once, so a command with a
  // plugin that does not load or a pipeline that does not parse fails before
  // it compiles anything.
  std::optional<PassHookFailure> load(const PassHookOptions &Options);

  // Registers the plugins' callbacks and the pipelines on `PB`. Call before
  // the analyses of `PB` are registered: a plugin may add its own.
  void registerCallbacks(llvm::PassBuilder &PB) const;

  // The plugins, for a pipeline LLVM builds itself (lto::Config).
  std::vector<llvm::PassPlugin *> plugins() const;

  // Everything the hooks contribute to a compiled artifact: the bytes of
  // each plugin file and each extension point with its pipeline. It joins
  // the key of every cached artifact, so an artifact compiled with one
  // plugin or pipeline is never reused for another.
  const std::string &identity() const { return Identity; }

private:
  // Stable addresses: lto::Config refers to the plugins by pointer.
  std::vector<std::unique_ptr<llvm::PassPlugin>> Plugins;
  std::vector<std::pair<std::string, std::string>> Pipelines;
  std::string Identity;
};

// The hooks of the command in progress, or null when it has none.
const PassHooks *activePassHooks();

// Loads a command's hooks and makes them the active ones until the scope
// ends. A scope inside another one (a command that runs itself again with
// other options) keeps the outer hooks.
class PassHookScope {
public:
  explicit PassHookScope(const PassHookOptions &Options);
  ~PassHookScope();
  PassHookScope(const PassHookScope &) = delete;
  PassHookScope &operator=(const PassHookScope &) = delete;

  const std::optional<PassHookFailure> &failure() const { return Failure; }

private:
  PassHooks Hooks;
  std::optional<PassHookFailure> Failure;
  bool Installed = false;
};

} // namespace scriptc

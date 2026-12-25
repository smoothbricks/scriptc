# scriptc LLVM code-generation helper

This out-of-process helper owns LLVM assembly and object emission for
scriptc. It is built against exactly LLVM 23.1.3 and currently contains only
the AArch64 backend. The shipping `@scriptc/llvm-darwin-arm64` package builds
and carries the executable; the compiler resolves that package directly and
never searches `PATH` for this program.

The ordinary workspace `pnpm -r build` does not rebuild this release artifact.
On macOS arm64, enter `nix develop` (or point `LLVM_DIR` at the pinned
`LLVM-23.1.3-macOS-ARM64` release archive with CMake and Ninja installed), then
build it explicitly when working on native emission or preparing a package:

```console
$ nix develop --command pnpm --filter @scriptc/llvm-darwin-arm64 build:native
```

The protocol is intentionally small and versioned:

The packaged helper itself requires macOS 15 or newer because that is the
minimum version of the pinned LLVM 23.1.3 release archive it statically links. Its emitted
assembly and objects separately target macOS 14 via the triple below.

```console
scriptc-llvm-codegen version --format=json
scriptc-llvm-codegen emit --input app.ll --output app.o --filetype obj \
  --target arm64-apple-macosx14.0.0 --opt-level 2 \
  --relocation-model pic --diagnostic-format json --source-path app.ts
```

Emission uses LLVM 23's default per-module O2 pipeline, including coroutine
lowering, verifies before and after optimization, and publishes through a
private sibling file so a failed or interrupted request cannot truncate the
requested output.

The helper also links, with lld's drivers built in rather than started as a
separate program:

```console
scriptc-llvm-codegen link <elf|macho|coff|mingw|wasm> -- <lld arguments>
```

The arguments after `--` are lld's own, not a compiler driver's. Each host
build carries the drivers it can link for scriptc: ELF and WebAssembly on
Linux, Mach-O and WebAssembly on macOS, and COFF, MinGW and WebAssembly on
Windows. `version --format=json` lists `lld-link` in `features`. The link runs
through `lld::lldMain`, so on the resident server it answers a request in
process; when lld reports that its engine cannot be entered again, the server
writes that answer and exits, and the next build starts a new one.

The helper links its own copy of LLVM 23.1.3's memory dependence analysis (`src/llvm/MemoryDependenceAnalysis.cpp`) with one change from a later LLVM (llvm/llvm-project#223456): an `!invariant.group` load whose pointer is a constant gets no dependency from other loads of that pointer. A constant's uses span every function in the module, and in LLVM 23.1.3 GVN could replace such a load with a load from another function, which crashed the optimizer.

Repeating `--output` divides the program into that many partitions, which are compiled concurrently and linked together. The helper splits the emitter's LLVM assembly text directly, so partitions also parse concurrently; input outside the emitter's narrow grammar is parsed whole and split with LLVM instead. Internal definitions that no other definition reaches are left out of every partition, and the others become hidden so partitions can reference each other. At opt-level 0 each partition is compiled independently. Optimized partitions follow the ThinLTO model: each is simplified and summarized on its own thread, a thin link decides which small functions every partition imports for inlining and which hidden definitions become internal again, and each partition is then optimized and compiled on its own thread. Partition placement depends only on the module and the partition count, so output never depends on the host.

`--dispatch-opt` picks how an optimized module compiles the emitter's generated dynamic-dispatch helpers (the `%dyn.class.*` bodies it builds for untyped property, method and class access): `off`, the default, keeps the program's own level for all of them; `light` runs the O1 function simplification over each helper of at least 512 instructions and marks it `optnone noinline`, so the O2 pipeline leaves it alone, while the smaller helpers keep the program's level. The helper takes `optnone` off again before code generation, so instruction selection still compiles those helpers at the program's level: at -O0 it would lower their switches over class and property hashes to chains of compares instead of jump tables. scriptc passes `light` for release program objects, because the large helpers are bodies the program calls directly and never inlines, so optimizing them at the program's level spends build time no program observes.

With `--split codegen`, several outputs divide only code generation. The helper optimizes the module whole, as it does for a single output, then divides its functions in module order into runs of about the same instruction count, one per output, and generates code for every output on its own thread. Linking the outputs in order lays the functions out as one output would. A local definition that another output uses becomes hidden so the objects can reference each other; the others stay local. Every output after the first is generated from a copy of the optimized module read back from bitcode with its use-list order, so each function's machine code matches a single output except for jumps to definitions that another output also uses. When one run would hold more than three quarters of the module's instructions, the first output holds the whole module and the other outputs are empty objects. Placement depends only on the optimized module and the output count. `--split codegen` requires an optimized build and no `--cache-dir`; scriptc passes it for optimized executables with more than 128 KiB of LLVM text that stay one partition.

In a `--cpu-dispatch` or `--target-cpu=x86-64-v3` module, each function has a baseline copy and an x86-64-v3 copy marked `scriptc-cpu-copy`. Partitioning places each x86-64-v3 copy with its baseline copy. After optimization, an x86-64-v3 copy whose code has vectors of at most 128 bits, none wider, and no rounding or bit-count intrinsic in a loop takes its baseline copy's optimized code, unless the baseline copy calls a function the module defines for another level, and its calls to baseline copies call their x86-64-v3 copies (`src/cpu-copies.h`).

WebAssembly code generation differs from LLVM's default pipeline in two ways that do not change its output. The pass that gives multiple-entry loops a single entry runs only on functions whose control flow is irreducible; its reachability analysis grows with the square of a function's block count even when it has nothing to change. Object emission also leaves out the module pass that collects external symbols for assembly declarations, so each function's machine code is freed once it is printed instead of when the whole module is compiled.

`--cache-dir <dir>` names a private directory the caller owns for one helper build. Simplified partitions are stored under the hash of their exact source and objects under the hash of the exact module after importing, each with a trailing digest and published by rename, so a rebuild recompiles only the partitions an edit can affect. Partitions drop the names of their struct types before the thin link, which would otherwise number same-named types from different partitions in an order that any edit can shift, changing the module after importing in partitions the edit did not touch.

`--jobs <n>` caps how many partitions a build parses, optimizes, thin-links and compiles at once (the default is one per hardware thread). scriptc passes the number the build's available memory can give a per-partition peak; the objects it emits do not depend on the count.

`--codegen-threads <n>` (or `SCRIPTC_CODEGEN_THREADS`) controls parallel post-optimization machine code generation for a single object output (`--filetype obj` with one `--output`). The whole-program middle-end optimization pipeline always runs on the unified module (unless `--disable-llvm-passes` is passed); when `n` is `0` (the default) and the optimized module is large enough on a host that can merge relocatable objects for the target, machine code generation splits the optimized functions across worker threads and merges the resulting parts into one relocatable object with all promoted internal symbols demoted back to local linkage. Passing `1` disables splitting and emits directly on one thread; `n > 1` requests up to `n` parallel parts. Targets without a host relocatable merger (such as WebAssembly and COFF), and Mach-O modules carrying DWARF compile units (`!llvm.dbg.cu`) or preexisting hidden globals, fall back cleanly to single-threaded emission so DWARF metadata and visibility are preserved verbatim.

`--disable-llvm-passes` skips the middle-end IR optimization pipeline (`buildPerModuleDefaultPipeline`) while keeping `TargetMachine` at the requested `--opt-level` `CodeGenOptLevel` and running single-object (including `--codegen-threads`) or `--split codegen` machine code generation directly on pre-optimized IR.

`emit` and `optimize` take passes from the caller and run them with the helper's own pipeline. `--passes-ep <point>=<pipeline>` adds a textual pass pipeline at one of LLVM's `PassBuilder` extension points, and may be repeated. The points are the ones `opt -passes-ep-<point>` names: `pipeline-start`, `pipeline-early-simplification`, `optimizer-early`, `optimizer-last`, `cgscc-optimizer-late`, `peephole`, `scalar-optimizer-late`, `vectorizer-start`, `vectorizer-end`, `late-loop-optimizations`, and `loop-optimizer-end`. The pipeline is the text `opt -passes` takes, for the pass manager the point fills: module passes at the first four, CGSCC passes at `cgscc-optimizer-late`, loop passes at the two loop points, and function passes at the others.

```console
scriptc-llvm-codegen emit --input app.ll --output app.o \
  --target x86_64-unknown-linux-gnu \
  --passes-ep 'optimizer-last=function(adce)'
```

`--load-pass-plugin <file>` loads an LLVM pass plugin, the shared library `opt -load-pass-plugin` takes. Its registration callback runs on every `PassBuilder` the command creates, so the plugin adds passes at extension points itself, and a pass it registers by name can appear in a `--passes-ep` pipeline. Loading a plugin needs a helper built with `-DSCRIPTC_PASS_PLUGINS=ON`, which exports LLVM's symbols for the plugin to resolve; such a helper lists `pass-plugins` in `features`. The packaged helpers are built without it, and a static Linux helper can't load a shared library at all, so they refuse the option with `pass_plugins_unsupported`. Build the plugin against the same LLVM release and without linking LLVM into it.

The helper loads every plugin and parses every pipeline before it compiles anything. A plugin that does not load fails the command with `pass_plugin_load_failed`, and a pipeline that does not parse with `pass_pipeline_invalid`. Both options add to the optimization pipeline, so they are refused with `--disable-llvm-passes`.

A build with several outputs runs a `--passes-ep` pipeline in each partition's pipeline before the thin link, where LLVM also runs the `optimizer-early` and `optimizer-last` points. The optimization after the thin link is LLVM's own and takes passes from plugins only. A single output, and `--split codegen`, run one pipeline with every point. The bytes of each plugin file and each point with its pipeline are part of the key of every artifact in `--cache-dir`, so an artifact compiled with one plugin or pipeline is never reused for another. The runtime units (`runtime-unit`) are not program code and take no passes from the caller.

`optimize` runs LLVM middle-end optimization and writes a single optimized LLVM IR (`.ll`, `--filetype ir`, default) or bitcode (`.bc`, `--filetype bc`) module without running machine code generation:

```console
scriptc-llvm-codegen optimize --input app.ll --output app.opt.ll \
  --target arm64-apple-macosx14.0.0 --opt-level 3 --jobs 8
```

For modules of at least 2 MiB at opt-levels 1, 2, or 3 (unless `--partitions 1` is passed), `optimize` chooses a partition count strictly from input size (up to 8, or `--partitions <n>`) so the output never depends on host thread count or `--jobs`. It splits the module into balanced ThinLTO partitions (parsing emitter text directly when possible, otherwise splitting the parsed module while keeping `linkonce`/`linkonce_odr` definitions alive across partitions), runs pre-link simplification and post-link ThinLTO optimization concurrently across `--jobs` threads, captures each partition's optimized IR before machine code generation, links the partitions back into one unified module, strips ThinLTO `!guid` metadata, deduplicates debug compile units, strips `.llvm.<hash>` promotion suffixes when the original name is free, restores pre-split symbol linkages and visibilities, runs lightweight post-merge cleanup (`GlobalOpt` and `GlobalDCE`), and verifies before publishing atomically. Partitioned optimization follows the ThinLTO model rather than whole-module `-O3`, because cross-partition globals and functions are external during per-partition passes before post-merge cleanup runs. Modules below 2 MiB, `--opt-level 0|s|z`, and `--partitions 1` run the single-module pipeline directly.

`link-support` links the runtime bitcode units a kept-export program reaches into its module without cloning the program module and lazily materializes only the runtime units reachability joins; `--filetype ir` (default) writes textual LLVM IR and `--filetype bc` writes LLVM bitcode.

`--import-bitcode <unit.bc>`, given once per runtime-pack unit that ships bitcode, imports runtime functions for inlining; scriptc's program builds do not pass it. Small runtime functions reachable from the program's runtime calls are imported as `available_externally` so LLVM can inline them; the runtime objects remain the only definitions. The helper never runs a sanitizer pass, so with import it also drops the emitter's inert `sanitize_address` attributes, which would otherwise block that inlining. Without `--import-bitcode` the module is optimized exactly as emitted.

Runtime-pack builds emit each unit of the executable `speed` flavor through the helper:

```console
scriptc-llvm-codegen runtime-unit --input unit.opt.bc --object unit.o \
  --target x86_64-unknown-linux-gnu --tag scr_array \
  [--function-sections --data-sections]
```

The input is the runtime compiler's bitcode for the unit. The command promotes unit-local symbols to hidden `<name>.scrunit.<tag>` globals and writes the object. With `--bitcode unit.bc` it also writes import bitcode from the same module, so imported bodies can reference the unit's private state and helpers. Runtime packs ship no bitcode, since program builds don't import it.

`prune-import` reduces a unit's `-emit-llvm` bitcode to import bitcode without promotion:

```console
scriptc-llvm-codegen prune-import --input unit.opt.bc --output unit.bc
```

Import bitcode keeps only what a program build can import: the importable bodies within the size limit at their call distance from any public function, and the constants they copy. Every other definition becomes a declaration, so a program imports exactly what it would from the whole unit while reading a fraction of it. Unpromoted unit-local symbols stay local, so `prune-import` bitcode offers only bodies that need none of them.

## Linux release builds

The Linux helper packages are released linked against LLVM 23.1.3 built from its release sources with ThinLTO and with `llvm.profdata.gz`, a profile of the helper's own code generation (`llvm-dist.mjs`). The helper's code generation is 5-9% faster with it than when the helper links LLVM's release archive, and its objects are identical. The release workflow downloads that build from the `LLVM_DIST_TAG` release of this repository; when the archive is missing, the helper links LLVM's release archive instead.

To build and use it locally, with clang, lld and llvm-profdata 23.1.3 on `PATH` (LLVM's release archive for the host has them):

```console
$ node scripts/build-llvm-dist.mjs --source llvm-project-23.1.3.src --prefix <dir>
$ LLVM_DIR=<dir>/lib/cmake/llvm SCRIPTC_LLVM_THINLTO=1 pnpm --filter @scriptc/llvm-linux-x64-gnu build:native
```

`SCRIPTC_LLVM_THINLTO=1` compiles and links the helper with clang, lld and ThinLTO, since that LLVM's archives hold bitcode, and optimizes the helper's own sources with the same profile. The link takes about 4 minutes on 4 cores.

The `llvm-dist` workflow (run by hand) builds the archive for x64 and arm64, checks that a helper linked against it gives the same objects as one linked against LLVM's release archive (`scripts/check-llvm-dist.mjs`), and attaches it to the release. The arm64 build uses the profile collected on x64, and its log reports how many functions the profile does not match there.

The profile depends on LLVM's sources and the kind of code scriptc emits, not on scriptc's commits. `scripts/refresh-llvm-profile.mjs` collects a new one after an LLVM version change: it builds LLVM with IR instrumentation and an instrumented helper, runs that helper on tsc-ts, five Effect fixtures, the runtime benchmark workloads and every 50th corpus program (`scripts/llvm-helper-inputs.mjs`), and merges the result. A new profile or LLVM version gets a new `LLVM_DIST_TAG`.

## The comptime evaluator

Each helper package's `build:native` script also builds `bin/scriptc-comptime` from `comptime/` (`comptime/build.mjs`): QuickJS-ng (`packages/runtime/vendor/quickjs-ng`), the runtime's port of V8's fdlibm (`packages/runtime/src/scr_ieee754.c`) and `comptime/comptime.c`, compiled with a clang-compatible driver (clang on macOS and Linux, where the executable is static like the helper; Zig's Windows GNU target on Windows). The Node-hosted compiler and the native compiler both start this executable for every `comptime` callback (`packages/compiler/src/frontend/comptime.ts`), so a callback has one behaviour.

```console
scriptc-comptime <javascript file> <timeout-ms> <memory-mb>
```

It evaluates the file as a script in a context that holds the ECMAScript built-ins and no host binding, and prints one line: the completion value as tagged JSON (`["number","42"]`, `["array",[...]]`, `["object",[[key, value], ...]]`), or `["error", kind, text]` where `kind` is `timeout`, `memory`, `thrown` or `refused`. A second thread ends the process when the time limit is past by half a second, for builtins the engine does not interrupt, and the memory limit is enforced in the allocator the engine is given. `Math`'s transcendental members and `hypot` compute Node's values; members whose Node result needs locale data, and `Number.prototype.toString` with a radix for a value that is not a safe integer, throw.

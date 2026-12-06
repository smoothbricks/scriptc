{
  description = "scriptc — compile TypeScript and JavaScript to fast native executables and WebAssembly";

  inputs = {
    # Pinned to the same nixpkgs revision as its consumers (wraps NixOS/nixpkgs
    # 8edc0c72e3a38faf5434e40d1f19431125fe4b30). Provides exact LLVM 23.1.3, which
    # native/llvm-codegen/CMakeLists.txt (find_package(LLVM 23.1.3 EXACT)) and
    # packages/compiler/src/backend/native-codegen-core.ts (NATIVE_CODEGEN_LLVM_VERSION)
    # both require.
    nixpkgs.url = "github:cachix/devenv-nixpkgs/760b85220489f69855e6df78a6d1dad5873f8bf6";
  };

  outputs = {
    self,
    nixpkgs,
  }: let
    # Nixpkgs 26.11 (devenv-nixpkgs/760b852) dropped x86_64-darwin.
    systems = [
      "aarch64-darwin"
      "aarch64-linux"
      "x86_64-linux"
    ];
    forAllSystems = nixpkgs.lib.genAttrs systems;

    cliManifest = builtins.fromJSON (builtins.readFile ./packages/cli/package.json);
    scriptcVersion = cliManifest.version;

    allowedTargets = builtins.concatStringsSep "," [
      "arm64-apple-macosx14.0.0"
      "x86_64-apple-macosx14.0.0"
      "x86_64-unknown-linux-gnu"
      "aarch64-unknown-linux-gnu"
      "x86_64-unknown-linux-musl"
      "aarch64-unknown-linux-musl"
      "x86_64-pc-windows-msvc"
      "wasm32-unknown-wasi"
      "wasm32-unknown-unknown"
      "arm64-apple-ios15.0.0"
      "arm64-apple-ios15.0.0-simulator"
      "aarch64-unknown-linux-android26"
    ];

    platformMeta = {
      aarch64-darwin = {
        llvmPkg = "llvm-darwin-arm64";
        runtimePkg = "runtime-darwin-arm64";
        helperArch = "arm64";
        defaultTarget = "arm64-apple-macosx14.0.0";
        defaultDataLayout = "e-m:o-p270:32:32-p271:32:32-p272:64:64-i64:64-i128:128-n32:64-S128-Fn32";
        comptimePlatform = "darwin";
        comptimeArgs = ["-arch" "arm64" "-mmacosx-version-min=14.0"];
        runtimeBuildScript = "packages/runtime-darwin-arm64/scripts/build.mjs";
        runtimeConfig = null;
      };
      x86_64-darwin = {
        llvmPkg = "llvm-darwin-x64";
        runtimePkg = "runtime-darwin-x64";
        helperArch = "x86_64";
        defaultTarget = "x86_64-apple-macosx14.0.0";
        defaultDataLayout = "e-m:o-p270:32:32-p271:32:32-p272:64:64-i64:64-i128:128-f80:128-n8:16:32:64-S128";
        comptimePlatform = "darwin";
        comptimeArgs = ["-arch" "x86_64" "-mmacosx-version-min=14.0"];
        runtimeBuildScript = "packages/runtime-darwin-x64/scripts/build.mjs";
        runtimeConfig = null;
      };
      x86_64-linux = {
        llvmPkg = "llvm-linux-x64-gnu";
        runtimePkg = "runtime-linux-x64-gnu";
        helperArch = "x86_64";
        defaultTarget = "x86_64-unknown-linux-gnu";
        defaultDataLayout = "e-m:e-p270:32:32-p271:32:32-p272:64:64-i64:64-i128:128-f80:128-n8:16:32:64-S128";
        comptimePlatform = "linux";
        comptimeArgs = [];
        runtimeBuildScript = null;
        runtimeConfig = {
          platform = "linux";
          runtimeDefines = ["_GNU_SOURCE"];
          threadArgs = ["-pthread"];
          target = {
            name = "linux-x64-gnu";
            llvm_triple = "x86_64-unknown-linux-gnu";
            architecture = "x64";
            object_format = "elf";
            minimum_os = "glibc 2.34";
          };
          compiler = "clang";
          compilerArgs = [];
          archiver = "ar";
          archiverArgs = [];
          targetArgs = ["-target" "x86_64-unknown-linux-gnu"];
          compileFlags = ["-ffunction-sections" "-fdata-sections"];
          icu = false;
          systemLibraries = [
            {
              name = "m";
              predicate = true;
            }
            {
              name = "gcc_eh";
              predicate = true;
            }
          ];
        };
      };
      aarch64-linux = {
        llvmPkg = "llvm-linux-arm64-gnu";
        runtimePkg = "runtime-linux-arm64-gnu";
        helperArch = "arm64";
        defaultTarget = "aarch64-unknown-linux-gnu";
        defaultDataLayout = "e-m:e-p270:32:32-p271:32:32-p272:64:64-i8:8:32-i16:16:32-i64:64-i128:128-n32:64-S128-Fn32";
        comptimePlatform = "linux";
        comptimeArgs = [];
        runtimeBuildScript = null;
        runtimeConfig = {
          platform = "linux";
          runtimeDefines = ["_GNU_SOURCE"];
          threadArgs = ["-pthread"];
          target = {
            name = "linux-arm64-gnu";
            llvm_triple = "aarch64-unknown-linux-gnu";
            architecture = "arm64";
            object_format = "elf";
            minimum_os = "glibc 2.34";
          };
          compiler = "clang";
          compilerArgs = [];
          archiver = "ar";
          archiverArgs = [];
          targetArgs = ["-target" "aarch64-unknown-linux-gnu"];
          compileFlags = ["-ffunction-sections" "-fdata-sections"];
          icu = false;
          systemLibraries = [
            {
              name = "m";
              predicate = true;
            }
            {
              name = "gcc_eh";
              predicate = true;
            }
          ];
        };
      };
    };
  in {
    packages = forAllSystems (system: let
      pkgs = nixpkgs.legacyPackages.${system};
      lib = pkgs.lib;
      meta = platformMeta.${system};

      # scriptc's codegen helper links LLVM 23.1.3 EXACT and validates
      # version.llvm_version === "23.1.3" at startup.
      llvmPackages = pkgs.llvmPackages_23;
      clangStdenv = llvmPackages.stdenv;
      node = pkgs.nodejs_24;
      pnpm = pkgs.pnpm_11;

      # On Linux, nixpkgs builds llvmPackages_21 (which pkgs.zig links statically)
      # with gcc 16.2.0, whose miscompiled ELFObjectWriter zeroes st_shndx on 1 in
      # every 64 STT_SECTION symbols in large objects (e.g. scr_json.o). Use the
      # official statically-linked Zig 0.16.0 release binary (built with Zig's own
      # Clang toolchain) on Linux so cross/musl packs emit valid ELF symbol tables.
      zigLinuxRelease = {
        x86_64-linux = {
          url = "https://ziglang.org/download/0.16.0/zig-x86_64-linux-0.16.0.tar.xz";
          sha256 = "70e49664a74374b48b51e6f3fdfbf437f6395d42509050588bd49abe52ba3d00";
        };
        aarch64-linux = {
          url = "https://ziglang.org/download/0.16.0/zig-aarch64-linux-0.16.0.tar.xz";
          sha256 = "ea4b09bfb22ec6f6c6ceac57ab63efb6b46e17ab08d21f69f3a48b38e1534f17";
        };
      };

      zigPkg =
        if builtins.hasAttr system zigLinuxRelease
        then
          pkgs.stdenvNoCC.mkDerivation {
            pname = "zig-bin";
            version = "0.16.0";
            src = pkgs.fetchurl zigLinuxRelease.${system};
            dontConfigure = true;
            dontBuild = true;
            # Static executable and its library tree: nothing to patch, strip or move.
            dontFixup = true;
            installPhase = ''
              runHook preInstall
              install -Dm755 zig "$out/bin/zig"
              mkdir -p "$out/lib"
              cp -r lib "$out/lib/zig"
              runHook postInstall
            '';
          }
        else pkgs.zig;

      darwinBuildInputs = lib.optionals clangStdenv.hostPlatform.isDarwin [
        pkgs.apple-sdk_15
      ];

      # 1. Native LLVM 23.1.3 codegen helper + QuickJS-ng comptime evaluator.
      llvmHelperSrc = lib.fileset.toSource {
        root = ./.;
        fileset = lib.fileset.unions [
          ./native/llvm-codegen
          ./packages/runtime/src
          ./packages/runtime/vendor/quickjs-ng
        ];
      };

      llvmHelper = clangStdenv.mkDerivation {
        pname = "scriptc-llvm-helper";
        version = scriptcVersion;
        src = llvmHelperSrc;

        nativeBuildInputs = [
          pkgs.cmake
          pkgs.ninja
          pkgs.pkg-config
          node
        ];

        buildInputs =
          [
            llvmPackages.llvm
            pkgs.zstd
            pkgs.zlib
            pkgs.libxml2
            pkgs.ncurses
            pkgs.libffi
          ]
          ++ darwinBuildInputs;

        dontUseCmakeConfigure = true;

        buildPhase = ''
          runHook preBuild

          cmake \
            -S native/llvm-codegen \
            -B build-helper \
            -G Ninja \
            -DLLVM_DIR="${llvmPackages.llvm.dev}/lib/cmake/llvm" \
            -DSCRIPTC_PACKAGE_VERSION="${scriptcVersion}" \
            -DSCRIPTC_HELPER_ARCH="${meta.helperArch}" \
            -DSCRIPTC_DEFAULT_TARGET="${meta.defaultTarget}" \
            -DSCRIPTC_DEFAULT_DATA_LAYOUT="${meta.defaultDataLayout}" \
            -DSCRIPTC_TARGET_BACKENDS="AArch64;X86;WebAssembly" \
            -DSCRIPTC_ALLOWED_TARGETS="${allowedTargets}" \
            -DCMAKE_BUILD_TYPE=Release

          cmake --build build-helper --target scriptc-llvm-codegen -j "$NIX_BUILD_CORES"

          node --input-type=module -e '
            import { buildComptimeEvaluator } from "./native/llvm-codegen/comptime/build.mjs";
            buildComptimeEvaluator({
              compiler: ["clang", ...${builtins.toJSON meta.comptimeArgs}],
              platform: ${builtins.toJSON meta.comptimePlatform},
              build: "build-comptime",
              output: "build-comptime/scriptc-comptime",
            });
          '

          runHook postBuild
        '';

        installPhase = ''
          runHook preInstall

          install -Dm755 build-helper/scriptc-llvm-codegen "$out/bin/scriptc-llvm-codegen"
          install -Dm755 build-comptime/scriptc-comptime "$out/bin/scriptc-comptime"

          runHook postInstall
        '';

        doInstallCheck = true;
        installCheckPhase = ''
          runHook preInstallCheck
          "$out/bin/scriptc-llvm-codegen" version --format=json | node --input-type=module -e '
            import { readFileSync } from "node:fs";
            const v = JSON.parse(readFileSync(0, "utf8"));
            if (v.protocol_version !== "1" || v.llvm_version !== "23.1.3" || v.scriptc_package_version !== ${builtins.toJSON scriptcVersion}) {
              throw new Error("unexpected helper identity: " + JSON.stringify(v));
            }
          '
          runHook postInstallCheck
        '';
      };

      # 2. Precompiled runtime packs (host + cross targets), built offline from
      #    vendored C sources using pinned Nix clang 23.1.3 / Zig 0.16.0 + llvm-helper.
      mkRuntimePack = {
        pkgName,
        buildScript ? null,
        runtimeConfig ? null,
        useZig ? false,
      }:
        clangStdenv.mkDerivation {
          pname = "scriptc-${pkgName}";
          version = scriptcVersion;
          src = lib.fileset.toSource {
            root = ./.;
            fileset = lib.fileset.unions [
              ./packages/runtime
              ./packages/runtime-pack-common
              (./packages + "/${pkgName}")
            ];
          };

          hardeningDisable = [ "stackprotector" "zerocallusedregs" ];

          nativeBuildInputs =
            [
              node
              llvmPackages.llvm
              llvmPackages.bintools
            ]
            ++ lib.optionals useZig [
              zigPkg
            ];

          buildInputs = lib.optionals (!useZig) darwinBuildInputs;

          dontConfigure = true;

          buildPhase = ''
            runHook preBuild

            export SCRIPTC_LLVM_CODEGEN="${llvmHelper}/bin/scriptc-llvm-codegen"
            export SCRIPTC_BUILD_CROSS=1
            ${
              if useZig
              then ''
                unset CC AR CXX LD NIX_CFLAGS_COMPILE NIX_LDFLAGS NIX_CXXSTDLIB_COMPILE NIX_CXXSTDLIB_LINK
                export ZIG_GLOBAL_CACHE_DIR="$TMPDIR/zig-global-cache"
                export ZIG_LOCAL_CACHE_DIR="$TMPDIR/zig-local-cache"
                mkdir -p "$ZIG_GLOBAL_CACHE_DIR" "$ZIG_LOCAL_CACHE_DIR"
              ''
              else ''
                export CC="${llvmPackages.clang}/bin/clang"
                export AR="${llvmPackages.bintools}/bin/ar"
              ''
            }

            ${
              if buildScript != null
              then ''
                node ${buildScript}
              ''
              else ''
                export SCRIPTC_RUNTIME_PACK_ROOT="$PWD/packages/${pkgName}"
                export SCRIPTC_RUNTIME_PACK_CONFIG=${lib.escapeShellArg (builtins.toJSON runtimeConfig)}
                node packages/runtime-pack-common/scripts/build.mjs
              ''
            }

            if [ -f "packages/${pkgName}/scripts/verify.mjs" ]; then
              node "packages/${pkgName}/scripts/verify.mjs"
            fi

            runHook postBuild
          '';

          installPhase = ''
            runHook preInstall

            mkdir -p "$out"
            cp -r "packages/${pkgName}/artifacts" "$out/artifacts"
            cp "packages/${pkgName}/runtime-pack.json" "$out/runtime-pack.json"

            runHook postInstall
          '';
        };

      mkLinuxGnuCrossConfig = arch: let
        tripleArch = if arch == "x64" then "x86_64" else "aarch64";
      in {
        platform = "linux";
        runtimeDefines = ["_GNU_SOURCE"];
        threadArgs = ["-pthread"];
        target = {
          name = "linux-${arch}-gnu";
          llvm_triple = "${tripleArch}-unknown-linux-gnu";
          architecture = arch;
          object_format = "elf";
          minimum_os = "glibc 2.34";
        };
        compiler = "zig";
        compilerArgs = ["cc"];
        archiver = "zig";
        archiverArgs = ["ar"];
        targetArgs = ["-target" "${tripleArch}-linux-gnu.2.34"];
        compileFlags = ["-ffunction-sections" "-fdata-sections"];
        forbiddenArtifactStrings = ["__isoc23_"];
        icu = false;
        systemLibraries = [
          {
            name = "m";
            predicate = true;
          }
          {
            name = "gcc_eh";
            predicate = true;
          }
        ];
      };

      runtimePacks =
        {
          runtime-linux-x64-musl = mkRuntimePack {
            pkgName = "runtime-linux-x64-musl";
            buildScript = "packages/runtime-linux-x64-musl/scripts/build.mjs";
            useZig = true;
          };
          runtime-linux-arm64-musl = mkRuntimePack {
            pkgName = "runtime-linux-arm64-musl";
            buildScript = "packages/runtime-linux-arm64-musl/scripts/build.mjs";
            useZig = true;
          };
        }
        // lib.optionalAttrs clangStdenv.hostPlatform.isDarwin {
          runtime-darwin-arm64 = mkRuntimePack {
            pkgName = "runtime-darwin-arm64";
            buildScript = "packages/runtime-darwin-arm64/scripts/build.mjs";
          };
          runtime-darwin-x64 = mkRuntimePack {
            pkgName = "runtime-darwin-x64";
            buildScript = "packages/runtime-darwin-x64/scripts/build.mjs";
          };
        }
        // lib.optionalAttrs clangStdenv.hostPlatform.isLinux {
          ${meta.runtimePkg} = mkRuntimePack {
            pkgName = meta.runtimePkg;
            runtimeConfig = meta.runtimeConfig;
          };
          ${
            if meta.runtimePkg == "runtime-linux-x64-gnu"
            then "runtime-linux-arm64-gnu"
            else "runtime-linux-x64-gnu"
          } = mkRuntimePack {
            pkgName =
              if meta.runtimePkg == "runtime-linux-x64-gnu"
              then "runtime-linux-arm64-gnu"
              else "runtime-linux-x64-gnu";
            runtimeConfig = mkLinuxGnuCrossConfig (
              if meta.runtimePkg == "runtime-linux-x64-gnu"
              then "arm64"
              else "x64"
            );
            useZig = true;
          };
        };

      runtimePack = runtimePacks.${meta.runtimePkg};
      runtimePackNames = builtins.attrNames runtimePacks;

      # 3. Full scriptc compiler + CLI package, built offline from workspace sources.
      pnpmManifestFileset = lib.fileset.unions [
        ./package.json
        ./pnpm-lock.yaml
        ./pnpm-workspace.yaml
        ./patches
        (lib.fileset.fileFilter (file: file.name == "package.json") ./packages)
        (lib.fileset.fileFilter (file: file.name == "package.json") ./internal)
        (lib.fileset.fileFilter (file: file.name == "package.json") ./tests/fixtures/effect4)
        (lib.fileset.fileFilter (file: file.name == "package.json") ./tests/fixtures/hono-starter)
      ];

      pnpmDepsSrc = lib.fileset.toSource {
        root = ./.;
        fileset = pnpmManifestFileset;
      };

      scriptcSrc = lib.fileset.toSource {
        root = ./.;
        fileset = lib.fileset.unions [
          pnpmManifestFileset
          ./tsconfig.base.json
          ./packages
        ];
      };

      pnpmDeps = pkgs.fetchPnpmDeps {
        pname = "scriptc";
        version = scriptcVersion;
        src = pnpmDepsSrc;
        pnpm = pnpm;
        fetcherVersion = 4;
        pnpmWorkspaces = ["./packages/*"];
        hash = "sha256-clw0LsdmHJIWYUMhZvvGBHjuuP/N7YgC5PBSjvMYpog=";
      };

      scriptc = pkgs.stdenvNoCC.mkDerivation {
        pname = "scriptc";
        version = scriptcVersion;
        src = scriptcSrc;

        inherit pnpmDeps;
        pnpmWorkspaces = ["./packages/*"];

        nativeBuildInputs =
          [
            node
            pnpm
            pkgs.pnpmConfigHook
          ]
          ++ lib.optionals pkgs.stdenv.hostPlatform.isLinux [
            pkgs.autoPatchelfHook
          ];

        buildInputs = lib.optionals pkgs.stdenv.hostPlatform.isLinux [
          pkgs.stdenv.cc.cc.lib
        ];

        autoPatchelfIgnoreMissingDeps = [
          "libc.musl-*.so.1"
        ];

        buildPhase = ''
          runHook preBuild

          ${lib.optionalString pkgs.stdenv.hostPlatform.isLinux ''
            autoPatchelf node_modules
          ''}

          pnpm -r --filter "./packages/*" run build

          runHook postBuild
        '';

        installPhase = ''
          runHook preInstall

          local dest="$out/libexec/scriptc"
          mkdir -p "$dest/packages" "$out/bin"

          cp package.json pnpm-workspace.yaml "$dest/"
          cp -R node_modules "$dest/node_modules"

          for pkg in \
            cli \
            compiler \
            experimental \
            node \
            runtime \
            threads \
            types \
            ${meta.llvmPkg} \
            ${lib.concatStringsSep " " runtimePackNames}; do
            cp -R "packages/$pkg" "$dest/packages/$pkg"
          done

          # Wire the Nix-built LLVM helper and runtime packs into their workspace packages.
          rm -rf "$dest/packages/${meta.llvmPkg}/bin"
          ln -s "${llvmHelper}/bin" "$dest/packages/${meta.llvmPkg}/bin"

          ${lib.concatMapStringsSep "\n" (pkgName: ''
            rm -rf "$dest/packages/${pkgName}/artifacts" "$dest/packages/${pkgName}/runtime-pack.json"
            ln -s "${runtimePacks.${pkgName}}/artifacts" "$dest/packages/${pkgName}/artifacts"
            ln -s "${runtimePacks.${pkgName}}/runtime-pack.json" "$dest/packages/${pkgName}/runtime-pack.json"
          '') runtimePackNames}

          # Remove pnpm workspace symlinks pointing to non-bundled optional platform packages.
          find "$dest" -type l ! -exec test -e {} \; -delete

          # Wrap scriptc with pinned Node 24 and Nix LLVM 23.1.3 toolchain on PATH.
          # Only default SCRIPTC_LINKER to host clang when no cross target is requested,
          # so cross targets (e.g. linux-musl via zig cc) keep their target defaultLinker.
          cat > "$out/bin/scriptc" <<EOF
          #!${pkgs.runtimeShell}
          set -euo pipefail
          export PATH="${llvmPackages.clang}/bin:${llvmPackages.llvm}/bin:${llvmPackages.lld}/bin:${llvmPackages.bintools}/bin:${zigPkg}/bin:\$PATH"
          export SCRIPTC_CC="\''${SCRIPTC_CC:-clang}"
          has_target_arg=0
          for arg in "\$@"; do
            case "\$arg" in
              --target|--target=*) has_target_arg=1; break ;;
            esac
          done
          if [ -z "\''${SCRIPTC_TARGET:-}" ] && [ "\$has_target_arg" -eq 0 ]; then
            export SCRIPTC_LINKER="\''${SCRIPTC_LINKER:-${llvmPackages.clang}/bin/clang}"
          fi
          exec "${node}/bin/node" "$dest/packages/cli/dist/bootstrap.js" "\$@"
          EOF
          chmod 755 "$out/bin/scriptc"

          runHook postInstall
        '';

        meta = {
          description = "Compile ordinary TypeScript and JavaScript to small, fast native executables and WebAssembly modules";
          homepage = "https://scriptc.dev";
          license = lib.licenses.asl20;
          mainProgram = "scriptc";
          platforms = systems;
        };
      };
    in ({
      inherit scriptc;
      default = scriptc;
      llvm-helper = llvmHelper;
      runtime-pack = runtimePack;
    } // runtimePacks));

    devShells = forAllSystems (system: let
      pkgs = nixpkgs.legacyPackages.${system};
      llvmPackages = pkgs.llvmPackages_23;
    in {
      default = pkgs.mkShell {
        packages =
          [
            pkgs.nodejs_24
            pkgs.pnpm_11
            pkgs.zig
            llvmPackages.clang
            llvmPackages.llvm
            llvmPackages.lld
            pkgs.cmake
            pkgs.ninja
            pkgs.pkg-config
            pkgs.zstd
            pkgs.zlib
          ]
          ++ pkgs.lib.optionals pkgs.stdenv.isDarwin [
            pkgs.apple-sdk_15
          ];

        LLVM_DIR = "${llvmPackages.llvm.dev}/lib/cmake/llvm";
      };
    });

    checks = forAllSystems (system: let
      pkgs = nixpkgs.legacyPackages.${system};
      scriptcPkg = self.packages.${system}.scriptc;
    in {
      smoke = pkgs.runCommand "scriptc-smoke-check" {} ''
        export HOME="$TMPDIR/home"
        mkdir -p "$HOME" "$TMPDIR/work/node_modules/@scriptc"
        ln -s "${scriptcPkg}/libexec/scriptc/packages/types" "$TMPDIR/work/node_modules/@scriptc/types"
        ln -s "${scriptcPkg}/libexec/scriptc/packages/experimental" "$TMPDIR/work/node_modules/@scriptc/experimental"

        cat > "$TMPDIR/work/smoke.ts" <<'EOF'
        import type { CheckFree, Int32, NoThrow, UInt64 } from "@scriptc/types";
        import { popcnt64, ctz64, probeEnabled, probeFire } from "@scriptc/experimental";

        class Holder {
          readonly lo: Int32;
          readonly hi: Int32;
          constructor(v: UInt64) {
            this.lo = Number(v & 0xffffffffn) | 0;
            this.hi = Number((v >> 32n) & 0xffffffffn) | 0;
          }
        }

        function sumUnboxed(buf: Uint32Array, seed: UInt64): CheckFree<NoThrow<UInt64>> {
          let acc: UInt64 = seed;
          for (let i: Int32 = 0; i < 4; i++) {
            acc = acc + BigInt(buf[i]!);
          }
          return acc;
        }

        const arr = new Uint32Array([10, 20, 30, 40]);
        const h = new Holder(0x0102030405060708n);
        const total: UInt64 = sumUnboxed(arr, 0x0102030405060708n);
        const bits: Int32 = popcnt64(total);
        const tz: Int32 = ctz64(total);
        const enabled: Int32 = probeEnabled("scriptc_smoke", "tick");
        if (enabled !== 0) {
          probeFire("scriptc_smoke", "tick", bits, total);
        }
        console.log(`lo=''${h.lo} hi=''${h.hi} total=''${total} bits=''${bits} tz=''${tz} probe=''${enabled}`);
        EOF

        "${scriptcPkg}/bin/scriptc" --version
        "${scriptcPkg}/bin/scriptc" build "$TMPDIR/work/smoke.ts" \
          -o "$TMPDIR/smoke-bin" \
          --tier static-only \
          --optimization speed
        actual="$("$TMPDIR/smoke-bin")"
        expected="lo=84281096 hi=16909060 total=72623859790382956 bits=16 tz=2 probe=0"
        if [ "$actual" != "$expected" ]; then
          echo "smoke output mismatch: got '$actual', expected '$expected'" >&2
          exit 1
        fi
        printf '%s\n' "$actual" > "$out"
      '';
    });
  };
}

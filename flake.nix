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
      };
      x86_64-linux = {
        llvmPkg = "llvm-linux-x64-gnu";
        runtimePkg = "runtime-linux-x64-gnu";
        helperArch = "x86_64";
        defaultTarget = "x86_64-unknown-linux-gnu";
        defaultDataLayout = "e-m:e-p270:32:32-p271:32:32-p272:64:64-i64:64-i128:128-f80:128-n8:16:32:64-S128";
        comptimePlatform = "linux";
        comptimeArgs = [];
      };
      aarch64-linux = {
        llvmPkg = "llvm-linux-arm64-gnu";
        runtimePkg = "runtime-linux-arm64-gnu";
        helperArch = "arm64";
        defaultTarget = "aarch64-unknown-linux-gnu";
        defaultDataLayout = "e-m:e-p270:32:32-p271:32:32-p272:64:64-i8:8:32-i16:16:32-i64:64-i128:128-n32:64-S128-Fn32";
        comptimePlatform = "linux";
        comptimeArgs = [];
      };
    };

    # On Linux, nixpkgs builds llvmPackages_21 (which pkgs.zig links statically)
    # with gcc 16.2.0, whose miscompiled ELFObjectWriter zeroes st_shndx on 1 in
    # every 64 STT_SECTION symbols in large objects (e.g. scr_json.o). Use the
    # official statically-linked Zig 0.16.0 release binary (built with Zig's own
    # Clang toolchain) on Linux so both packages and devShells emit valid ELF
    # symbol tables.
    # Published Stage-0 native scriptc seeds from npm for fast native self-hosting
    # across all supported platforms (eliminates the ~15m Node.js bootstrap).
    scriptcSeedVersion = "0.5.2";
    npmRegistryHost = "registry.npmjs.org";
    scriptcSeedRelease = {
      x86_64-linux = {
        cliPkg = "cli-linux-x64-gnu";
        cliHash = "sha512-B1iU764G97gGGtuQhrWIreGYqHFIOYy3AzCwbp9xppGzULo89uRm+5kWLLKOEmIwrxBnB2sfQNBjOuCWwkypgw==";
        llvmPkg = "llvm-linux-x64-gnu";
        llvmHash = "sha512-ryTkdxIXWGPP4N5Ik9Xz3aK3kiOamhwKYSkk8GGTkHOoHzKhNr0ww+t1fGSOHaMMsCZJk+LkJpm20hgAXFYoog==";
        runtimePkg = "runtime-linux-x64-gnu";
        runtimeHash = "sha512-Ea8y9hpoXnolESL9lSUcsuPBi8UccNQxYKm9rugTnSuFjc7LtnrRotXBLK/G+wcUw49VJ77e4Xcm/i4Rr2lYYw==";
      };
      aarch64-linux = {
        cliPkg = "cli-linux-arm64-gnu";
        cliHash = "sha512-5O57cNeD5epZy7au4N0PL8/gyGat4X4R0i5jQ36Lbq5aKouXBZm5U0JkWmSO6P1meMIb7ag/gEfL5a/J1u6+gg==";
        llvmPkg = "llvm-linux-arm64-gnu";
        llvmHash = "sha512-Lx6+aKksPoGqazEclGaBesUJXcnyD7hCtyDRVK+t6QGE7kZnMexCUYo2AZjdutSOhofp2UP8PJOlrA7JuxPxhQ==";
        runtimePkg = "runtime-linux-arm64-gnu";
        runtimeHash = "sha512-n8Dm7nC+y6jHOpgfZ5I77qiq1br2olbCb6zSmz8dxiBaenlCKT4Cfh8Bp/mogBw8hNJc958hI/PzBtAKPHRY3w==";
      };
      aarch64-darwin = {
        cliPkg = "cli-darwin-arm64";
        cliHash = "sha512-8ASpEnXmwiUiY3HVaqbS6ovwxCUcUzFab1bs1GNUD74na9kwMt59rK5tD4w5LFsRtBiODbSixgh1TdmxCxsrrQ==";
        llvmPkg = "llvm-darwin-arm64";
        llvmHash = "sha512-Iw8D5THVTIlunFZZrssd5TeilXZabrLX7FWswwRUNe/rlLfja4xBUxVH9NwWdceFt0lDoXR+rogCMlsTC3yPRA==";
        runtimePkg = "runtime-darwin-arm64";
        runtimeHash = "sha512-NvfkDbpE+KdNS2MErWlOBjbkYvhJKJQcVliqrIvb5yiLSxuA+7c+iNxWRv9wjHK7L0NpxsmMYCnxAsLoOSVj0Q==";
      };
    };

    # Pinned forked Stage-0 native scriptc seed binaries built from smoothbricks/scriptc
    # (includes --keep-exports, --export-init, --ffi, --define, and parallel partitioned --emit=obj).
    # On platforms with a pinned forked seed, both scriptcNative and scriptcEmbed compile directly
    # with scriptcSeed in parallel (eliminating serialization of scriptcEmbed behind scriptcNative).
    scriptcForkedSeedRelease = {
      x86_64-linux = {
        version = "0.5.2-dd034dfbf0";
        url = "https://github.com/smoothbricks/scriptc/releases/download/seed-0.5.2-dd034dfbf0/scriptc-fork-seed-0.5.2-dd034dfbf0-linux-x64-gnu.tar.xz";
        hash = "sha256-AiLrDtOfZ1fiGF74/v7EKNKc/DOQtSoe1YkzT2KxkWE=";
      };
      aarch64-darwin = {
        version = "0.5.2-885ed92a25";
        url = "https://github.com/smoothbricks/scriptc/releases/download/seed-0.5.2-885ed92a25/scriptc-fork-seed-0.5.2-885ed92a25-darwin-arm64.tar.xz";
        hash = "sha256-rorQr8qQ6H3lXRttJjUi4J2Vcx7EnJvJN5cY2lazYlE=";
      };
    };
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

    mkZigPkg = system: pkgs:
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

      zigPkg = mkZigPkg system pkgs;

      darwinBuildInputs = lib.optionals clangStdenv.hostPlatform.isDarwin [
        pkgs.apple-sdk_15
      ];

      # 1. Native LLVM 23.1.3 codegen helper + QuickJS-ng comptime evaluator.
      # comptime/build.mjs compiles only scr_ieee754.{c,h} from packages/runtime/src,
      # so edits to other runtime C units never invalidate llvmHelper.
      llvmHelperSrc = lib.fileset.toSource {
        root = ./.;
        fileset = lib.fileset.unions [
          ./native/llvm-codegen
          ./packages/runtime/src/scr_ieee754.c
          ./packages/runtime/src/scr_ieee754.h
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
            llvmPackages.lld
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
            -DLLD_DIR="${llvmPackages.lld.dev}/lib/cmake/lld" \
            -DSCRIPTC_PACKAGE_VERSION="${scriptcVersion}" \
            -DSCRIPTC_HELPER_ARCH="${meta.helperArch}" \
            -DSCRIPTC_DEFAULT_TARGET="${meta.defaultTarget}" \
            -DSCRIPTC_DEFAULT_DATA_LAYOUT="${meta.defaultDataLayout}" \
            -DSCRIPTC_TARGET_BACKENDS="AArch64;X86;WebAssembly" \
            -DSCRIPTC_ALLOWED_TARGETS="${allowedTargets}" \
            -DCMAKE_BUILD_TYPE=Release

          node --input-type=module -e '
            import { buildComptimeEvaluator } from "./native/llvm-codegen/comptime/build.mjs";
            buildComptimeEvaluator({
              compiler: ["clang", ...${builtins.toJSON meta.comptimeArgs}],
              platform: ${builtins.toJSON meta.comptimePlatform},
              build: "build-comptime",
              output: "build-comptime/scriptc-comptime",
            });
          ' &
          comptime_pid=$!

          cmake --build build-helper --target scriptc-llvm-codegen -j "$NIX_BUILD_CORES"
          wait "$comptime_pid"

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

      # Pinned ICU4C 78.3 release archives (matching packages/runtime-pack-common/scripts/icu-inputs.mjs)
      # pre-populated into node_modules/.cache for offline Nix runtime-pack builds.
      icuSourcesTarball = pkgs.fetchurl {
        url = "https://github.com/unicode-org/icu/releases/download/release-78.3/icu4c-78.3-sources.tgz";
        sha256 = "3a2e7a47604ba702f345878308e6fefeca612ee895cf4a5f222e7955fabfe0c0";
      };
      icuDataZip = pkgs.fetchurl {
        url = "https://github.com/unicode-org/icu/releases/download/release-78.3/icu4c-78.3-data-bin-l.zip";
        sha256 = "982619632b78887f1895b063e96e8c3cc7f99283337c8abbd05aa71635de613c";
      };

      # 2. Precompiled runtime packs (host + cross targets), built offline from
      #    vendored C sources using pinned Nix clang 23.1.3 / Zig 0.16.0 + llvm-helper.
      # Pinned macOS 15 SDK fetched lazily from nixpkgs's apple-sdk metadata
      # (pure fetchurl + pbzx + cpio, works natively on Linux hosts) so ICU's
      # Darwin build can include <tzfile.h> via SDKROOT when cross-compiling
      # runtime-darwin-* packs from Linux.
      macosCrossSdk =
        let
          sdkVersions = builtins.fromJSON (builtins.readFile (pkgs.path + "/pkgs/by-name/ap/apple-sdk/metadata/versions.json"));
          fetchSdk = pkgs.callPackage (pkgs.path + "/pkgs/by-name/ap/apple-sdk/common/fetch-sdk.nix") {};
        in
          fetchSdk sdkVersions."15";

      mkRuntimePack = {
        pkgName,
        buildScript,
        useZig ? false,
        hasIcu ? false,
        darwinSdkRoot ? null,
      }: let
        needsZig = useZig || hasIcu;
      in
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

          hardeningDisable = ["all"];

          nativeBuildInputs =
            [
              node
              llvmPackages.llvm
              llvmPackages.bintools
            ]
            ++ lib.optionals needsZig [
              zigPkg
            ];

          buildInputs = lib.optionals (!useZig) darwinBuildInputs;

          dontConfigure = true;

          buildPhase = ''
            runHook preBuild

            mkdir -p node_modules/.cache/scriptc-icu-sources node_modules/.cache/scriptc-icu-data
            ln -sfn "${icuSourcesTarball}" node_modules/.cache/scriptc-icu-sources/icu4c-78.3-sources.tgz
            ln -sfn "${icuDataZip}" node_modules/.cache/scriptc-icu-data/icu4c-78.3-data-bin-l.zip

            export SCRIPTC_LLVM_CODEGEN="${llvmHelper}/bin/scriptc-llvm-codegen"
            export SCRIPTC_BUILD_CROSS=1
            ${lib.optionalString (darwinSdkRoot != null) ''
              export SDKROOT="${darwinSdkRoot}"
            ''}
            ${lib.optionalString needsZig ''
              export ZIG_GLOBAL_CACHE_DIR="$TMPDIR/zig-global-cache"
              export ZIG_LOCAL_CACHE_DIR="$TMPDIR/zig-local-cache"
              mkdir -p "$ZIG_GLOBAL_CACHE_DIR" "$ZIG_LOCAL_CACHE_DIR"
            ''}
            ${
              if useZig
              then ''
                unset CC AR CXX LD NIX_CFLAGS_COMPILE NIX_LDFLAGS NIX_CXXSTDLIB_COMPILE NIX_CXXSTDLIB_LINK
              ''
              else ''
                export PATH="${llvmPackages.clang}/bin:${llvmPackages.bintools}/bin:$PATH"
                export CC=clang
                export AR=ar
              ''
            }

            node ${buildScript}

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

      darwinPackCrossArgs = lib.optionalAttrs (!clangStdenv.hostPlatform.isDarwin) {
        useZig = true;
        darwinSdkRoot = macosCrossSdk;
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
          runtime-darwin-arm64 = mkRuntimePack ({
            pkgName = "runtime-darwin-arm64";
            buildScript = "packages/runtime-darwin-arm64/scripts/build.mjs";
            hasIcu = true;
          } // darwinPackCrossArgs);
          runtime-darwin-x64 = mkRuntimePack ({
            pkgName = "runtime-darwin-x64";
            buildScript = "packages/runtime-darwin-x64/scripts/build.mjs";
            hasIcu = true;
          } // darwinPackCrossArgs);
        }
        // lib.optionalAttrs clangStdenv.hostPlatform.isLinux {
          runtime-linux-x64-gnu = mkRuntimePack {
            pkgName = "runtime-linux-x64-gnu";
            buildScript = "packages/runtime-linux-x64-gnu/scripts/build.mjs";
            useZig = true;
          };
          runtime-linux-arm64-gnu = mkRuntimePack {
            pkgName = "runtime-linux-arm64-gnu";
            buildScript = "packages/runtime-linux-arm64-gnu/scripts/build.mjs";
            useZig = true;
          };
        };

      runtimePack = runtimePacks.${meta.runtimePkg};
      # Default builds only the single running system target. Cross runtime packs
      # remain lazy standalone outputs (packages.<system>.runtime-*) and are wired
      # only into the opt-in wrapper packages below.
      hostRuntimePackNames = [meta.runtimePkg];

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

      embedOverlayFileset = lib.fileset.unions [
        ./scripts/build-embed-archive.mjs
        ./packages/compiler/src/embed
      ];

      embedOverlaySrc = lib.fileset.toSource {
        root = ./.;
        fileset = embedOverlayFileset;
      };

      runtimeFileset = lib.fileset.unions [
        ./packages/runtime/src
        ./packages/runtime/vendor
      ];

      runtimeFullSrc = lib.fileset.toSource {
        root = ./.;
        fileset = runtimeFileset;
      };

      scriptcCompilerSrc = lib.fileset.toSource {
        root = ./.;
        fileset =
          lib.fileset.difference (lib.fileset.unions [
            pnpmManifestFileset
            ./LICENSE
            ./scripts/materialize-node-types.mjs
            ./scripts/build-native-cli.mts
            ./scripts/build-native-cli-profile.mjs
            ./scripts/native-cli-assets.mts
            ./scripts/native-cli-bundle.mjs
            ./tsconfig.base.json
            ./packages
          ])
          (lib.fileset.unions [
            embedOverlayFileset
            runtimeFileset
          ]);
      };

      pnpmDeps = pkgs.fetchPnpmDeps {
        pname = "scriptc";
        version = scriptcVersion;
        src = pnpmDepsSrc;
        pnpm = pnpm;
        fetcherVersion = 4;
        pnpmWorkspaces = ["./packages/*"];
        hash = "sha256-s/N07xNBFWYFmRLGhZnmHv0wLYN0Nc+3mbDvEA4JmZU=";
      };

      runtimePackTargetName = pkgName:
        if pkgName == "runtime-darwin-arm64" then "macos-arm64"
        else if pkgName == "runtime-darwin-x64" then "macos-x64"
        else lib.removePrefix "runtime-" pkgName;

      # 3a. Compiler JS build independent of packages/runtime/{src,vendor} and runtimePacks.
      scriptcCompilerJs = pkgs.stdenvNoCC.mkDerivation {
        pname = "scriptc-compiler-js";
        version = scriptcVersion;
        src = scriptcCompilerSrc;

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
          mkdir -p "$dest/packages" "$dest/scripts"

          cp package.json pnpm-workspace.yaml LICENSE tsconfig.base.json "$dest/"
          cp -R node_modules "$dest/node_modules"
          cp scripts/build-native-cli.mts \
            scripts/build-native-cli-profile.mjs \
            scripts/native-cli-assets.mts \
            scripts/native-cli-bundle.mjs \
            "$dest/scripts/"

          for pkg in \
            cli \
            compiler \
            experimental \
            node \
            runtime \
            threads \
            types \
            ${meta.llvmPkg} \
            ${lib.concatStringsSep " " hostRuntimePackNames}; do
            cp -R "packages/$pkg" "$dest/packages/$pkg"
          done

          # Wire the Nix-built LLVM helper into its workspace package.
          rm -rf "$dest/packages/${meta.llvmPkg}/bin"
          ln -s "${llvmHelper}/bin" "$dest/packages/${meta.llvmPkg}/bin"

          # Remove pnpm workspace symlinks pointing to non-bundled optional platform packages.
          find "$dest" -type l ! -exec test -e {} \; -delete

          runHook postInstall
        '';
      };

      # 3b. Fast wrapper layering live packages/runtime/{src,vendor} and host runtimePacks
      #     onto scriptcCompilerJs without rebuilding TypeScript.
      scriptcJs = pkgs.stdenvNoCC.mkDerivation {
        pname = "scriptc-js";
        version = scriptcVersion;
        dontUnpack = true;
        dontConfigure = true;
        dontBuild = true;

        installPhase = ''
          runHook preInstall

          local src="${scriptcCompilerJs}/libexec/scriptc"
          local dest="$out/libexec/scriptc"
          mkdir -p "$dest/packages" "$dest/scripts" "$out/bin"

          cp "$src/package.json" "$src/pnpm-workspace.yaml" "$src/LICENSE" "$src/tsconfig.base.json" "$dest/"
          cp -R "$src/scripts/." "$dest/scripts/"

          # Symlink node_modules while overlaying pnpm's @scriptc workspace links to this tree.
          mkdir -p "$dest/node_modules/.pnpm/node_modules/@scriptc"
          for entry in "$src/node_modules"/* "$src/node_modules"/.[!.]*; do
            [ -e "$entry" ] || [ -L "$entry" ] || continue
            base="$(basename "$entry")"
            if [ "$base" != ".pnpm" ]; then
              ln -s "$entry" "$dest/node_modules/$base"
            fi
          done
          for entry in "$src/node_modules/.pnpm"/*; do
            [ -e "$entry" ] || [ -L "$entry" ] || continue
            base="$(basename "$entry")"
            if [ "$base" != "node_modules" ]; then
              ln -s "$entry" "$dest/node_modules/.pnpm/$base"
            fi
          done
          if [ -d "$src/node_modules/.pnpm/node_modules" ]; then
            for entry in "$src/node_modules/.pnpm/node_modules"/*; do
              [ -e "$entry" ] || [ -L "$entry" ] || continue
              base="$(basename "$entry")"
              if [ "$base" != "@scriptc" ]; then
                ln -s "$entry" "$dest/node_modules/.pnpm/node_modules/$base"
              fi
            done
          fi
          if [ -d "$src/node_modules/.pnpm/node_modules/@scriptc" ]; then
            for entry in "$src/node_modules/.pnpm/node_modules/@scriptc"/*; do
              [ -e "$entry" ] || [ -L "$entry" ] || continue
              base="$(basename "$entry")"
              ln -s "$entry" "$dest/node_modules/.pnpm/node_modules/@scriptc/$base"
            done
          fi
          ln -sfn "../../../../packages/runtime" "$dest/node_modules/.pnpm/node_modules/@scriptc/runtime"
          ${lib.concatMapStringsSep "\n" (pkgName: ''
              ln -sfn "../../../../packages/${pkgName}" "$dest/node_modules/.pnpm/node_modules/@scriptc/${pkgName}"
            '')
            hostRuntimePackNames}

          # Keep real JS entry trees under $dest so Node resolves packages/compiler/node_modules
          # inside $dest (seeing overlaid runtime + runtimePacks) without --preserve-symlinks.
          cp -R "$src/packages/cli" "$dest/packages/cli"
          mkdir -p "$dest/packages/compiler"
          for entry in "$src/packages/compiler"/*; do
            [ -e "$entry" ] || [ -L "$entry" ] || continue
            base="$(basename "$entry")"
            case "$base" in
              dist|node_modules|package.json|LICENSE|surface-manifest.json|tsconfig.json)
                cp -R "$entry" "$dest/packages/compiler/$base"
                ;;
              *)
                ln -s "$entry" "$dest/packages/compiler/$base"
                ;;
            esac
          done
          for pkg in experimental node threads types ${meta.llvmPkg}; do
            ln -s "$src/packages/$pkg" "$dest/packages/$pkg"
          done

          # Overlay live packages/runtime/{src,vendor}.
          mkdir -p "$dest/packages/runtime"
          cp "$src/packages/runtime/package.json" "$dest/packages/runtime/package.json"
          ln -s "${runtimeFullSrc}/packages/runtime/src" "$dest/packages/runtime/src"
          ln -s "${runtimeFullSrc}/packages/runtime/vendor" "$dest/packages/runtime/vendor"

          # Overlay live host runtimePacks (copy package.json so require.resolve realpath stays in $dest).
          ${lib.concatMapStringsSep "\n" (pkgName: ''
              mkdir -p "$dest/packages/${pkgName}"
              cp "$src/packages/${pkgName}/package.json" "$dest/packages/${pkgName}/package.json"
              for entry in "$src/packages/${pkgName}"/*; do
                [ -e "$entry" ] || [ -L "$entry" ] || continue
                base="$(basename "$entry")"
                if [ "$base" != "package.json" ] && [ "$base" != "artifacts" ] && [ "$base" != "runtime-pack.json" ]; then
                  ln -s "$entry" "$dest/packages/${pkgName}/$base"
                fi
              done
              ln -s "${runtimePacks.${pkgName}}/artifacts" "$dest/packages/${pkgName}/artifacts"
              ln -s "${runtimePacks.${pkgName}}/runtime-pack.json" "$dest/packages/${pkgName}/runtime-pack.json"
            '')
            hostRuntimePackNames}

          # Wrap Node-hosted scriptc with pinned Node 24 and Nix LLVM 23.1.3 toolchain on PATH.
          cat > "$out/bin/scriptc-js" <<EOF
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
          chmod 755 "$out/bin/scriptc-js"
          ln -s scriptc-js "$out/bin/scriptc"

          runHook postInstall
        '';
      };

      # 3b. Stage-0 published native scriptc seed.
      # When a forked smoothbricks/scriptc seed is pinned for the host platform, use it directly
      # wired against the Nix-built llvmHelper + runtimePack so BOTH scriptcNative and scriptcEmbed
      # compile in parallel with zero dependency from scriptcEmbed on scriptcNative.
      # Otherwise fall back to the upstream npm seed for scriptcNative and compile scriptcEmbed
      # with scriptcNative.
      hasForkedSeed = builtins.hasAttr system scriptcForkedSeedRelease;
      seedSpec = scriptcSeedRelease.${system};
      scriptcSeedCliTarball = pkgs.fetchurl {
        url = "https://" + npmRegistryHost + "/@scriptc/${seedSpec.cliPkg}/-/${seedSpec.cliPkg}-${scriptcSeedVersion}.tgz";
        hash = seedSpec.cliHash;
      };
      scriptcSeedLlvmTarball = pkgs.fetchurl {
        url = "https://" + npmRegistryHost + "/@scriptc/${seedSpec.llvmPkg}/-/${seedSpec.llvmPkg}-${scriptcSeedVersion}.tgz";
        hash = seedSpec.llvmHash;
      };
      scriptcSeedRuntimeTarball = pkgs.fetchurl {
        url = "https://" + npmRegistryHost + "/@scriptc/${seedSpec.runtimePkg}/-/${seedSpec.runtimePkg}-${scriptcSeedVersion}.tgz";
        hash = seedSpec.runtimeHash;
      };

      runtimeSourcesOnly = lib.fileset.toSource {
        root = ./packages/runtime/src;
        fileset = ./packages/runtime/src;
      };

      forkedSeedMetaSrc = lib.fileset.toSource {
        root = ./.;
        fileset = ./packages/${meta.llvmPkg}/package.json;
      };

      scriptcSeed =
        if hasForkedSeed
        then
          let
            forkedSeedSpec = scriptcForkedSeedRelease.${system};
          in
          pkgs.stdenvNoCC.mkDerivation {
            pname = "scriptc-seed";
            version = forkedSeedSpec.version;
            src = pkgs.fetchurl {
              inherit (forkedSeedSpec) url hash;
            };
            sourceRoot = "scriptc-seed";

            nativeBuildInputs =
              [
                node
              ]
              ++ lib.optionals pkgs.stdenv.hostPlatform.isLinux [
                pkgs.autoPatchelfHook
              ];

            buildInputs = lib.optionals pkgs.stdenv.hostPlatform.isLinux [
              pkgs.stdenv.cc.cc.lib
              pkgs.zlib
              pkgs.zstd
            ];

            dontConfigure = true;
            dontBuild = true;
            dontStrip = true;

            installPhase = ''
              runHook preInstall

              local dest="$out/libexec/scriptc-seed"
              mkdir -p "$dest" "$out/bin" "$dest/lib/llvm" "$dest/lib/${meta.runtimePkg}"
              cp -a . "$dest/"
              chmod -R u+w "$dest"

              cp "${forkedSeedMetaSrc}/packages/${meta.llvmPkg}/package.json" "$dest/lib/llvm/package.json"
              ln -s "${llvmHelper}/bin" "$dest/lib/llvm/bin"

              # Wire the static Stage-0 runtime tarball so scriptcSeed (used solely for --emit=obj)
              # never depends on live packages/runtime/src or runtimePack.
              tar -xzf "${scriptcSeedRuntimeTarball}" --strip-components=1 -C "$dest/lib/${meta.runtimePkg}"

              chmod 755 "$dest/bin/scriptc"
              if [ -f "$dest/lib/tsc-ts/lib/tsc-ts" ]; then
                chmod 755 "$dest/lib/tsc-ts/lib/tsc-ts"
              fi
              if [ -f "$dest/lib/typescript/lib/tsc" ]; then
                chmod 755 "$dest/lib/typescript/lib/tsc"
              fi

              "${node}/bin/node" --input-type=module -e '
                import fs from "node:fs";
                const manifestPath = process.argv[1];
                const runtimePkg = process.argv[2];
                const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
                manifest.llvm_package = "../lib/llvm";
                manifest.runtime_pack = "../lib/" + runtimePkg;
                manifest.runtime_packs = [{ target: manifest.target, path: "../lib/" + runtimePkg }];
                delete manifest.runtime_sources;
                manifest.linker = "clang";
                manifest.linker_args = [];
                fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
              ' "$dest/bin/scriptc.json" "${meta.runtimePkg}"

              cat > "$out/bin/scriptc-seed" <<EOF
              #!${pkgs.runtimeShell}
              set -euo pipefail
              unset SCRIPTC_LLVM_HELPER SCRIPTC_TOOLCHAIN SCRIPTC_RUNTIME_PACK
              export PATH="${llvmPackages.clang}/bin:${llvmPackages.llvm}/bin:${llvmPackages.lld}/bin:${llvmPackages.bintools}/bin:${zigPkg}/bin:\$PATH"
              export SCRIPTC_CC="\''${SCRIPTC_CC:-clang}"
              export SCRIPTC_LINKER="\''${SCRIPTC_LINKER:-${llvmPackages.clang}/bin/clang}"
              exec "$dest/bin/scriptc" "\$@"
              EOF
              chmod 755 "$out/bin/scriptc-seed"

              runHook postInstall
            '';
          }
        else
          pkgs.stdenvNoCC.mkDerivation {
            pname = "scriptc-seed";
            version = scriptcSeedVersion;
            src = scriptcSeedCliTarball;
            sourceRoot = "package";

            nativeBuildInputs =
              [
                node
              ]
              ++ lib.optionals pkgs.stdenv.hostPlatform.isLinux [
                pkgs.autoPatchelfHook
              ];

            buildInputs = lib.optionals pkgs.stdenv.hostPlatform.isLinux [
              pkgs.stdenv.cc.cc.lib
              pkgs.zlib
              pkgs.zstd
            ];

            dontConfigure = true;
            dontBuild = true;
            dontStrip = true;

            installPhase = ''
              runHook preInstall

              local dest="$out/libexec/scriptc-seed"
              mkdir -p "$dest" "$out/bin" "$dest/lib/llvm" "$dest/lib/${seedSpec.runtimePkg}"
              cp -a dist/. "$dest/"

              tar -xzf "${scriptcSeedLlvmTarball}" --strip-components=1 -C "$dest/lib/llvm"
              tar -xzf "${scriptcSeedRuntimeTarball}" --strip-components=1 -C "$dest/lib/${seedSpec.runtimePkg}"

              chmod 755 "$dest/bin/scriptc"
              chmod 755 "$dest/lib/llvm/bin/scriptc-llvm-codegen" "$dest/lib/llvm/bin/scriptc-comptime"
              if [ -f "$dest/lib/tsc-ts/lib/tsc-ts" ]; then
                chmod 755 "$dest/lib/tsc-ts/lib/tsc-ts"
              fi
              if [ -f "$dest/lib/typescript/lib/tsc" ]; then
                chmod 755 "$dest/lib/typescript/lib/tsc"
              fi

              "${node}/bin/node" --input-type=module -e '
                import fs from "node:fs";
                const manifestPath = process.argv[1];
                const runtimePkg = process.argv[2];
                const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
                manifest.llvm_package = "../lib/llvm";
                manifest.runtime_pack = "../lib/" + runtimePkg;
                manifest.runtime_packs = [{ target: manifest.target, path: "../lib/" + runtimePkg }];
                manifest.linker = "clang";
                manifest.linker_args = [];
                fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
              ' "$dest/bin/scriptc.json" "${seedSpec.runtimePkg}"

              cat > "$out/bin/scriptc-seed" <<EOF
              #!${pkgs.runtimeShell}
              set -euo pipefail
              unset SCRIPTC_LLVM_HELPER SCRIPTC_TOOLCHAIN SCRIPTC_RUNTIME_PACK
              export PATH="${llvmPackages.clang}/bin:${llvmPackages.llvm}/bin:${llvmPackages.lld}/bin:${llvmPackages.bintools}/bin:${zigPkg}/bin:\$PATH"
              export SCRIPTC_CC="\''${SCRIPTC_CC:-clang}"
              export SCRIPTC_LINKER="\''${SCRIPTC_LINKER:-${llvmPackages.clang}/bin/clang}"
              exec "$dest/bin/scriptc" "\$@"
              EOF
              chmod 755 "$out/bin/scriptc-seed"

              runHook postInstall
            '';
          };

      embedCompiler =
        if hasForkedSeed
        then "${scriptcSeed}/bin/scriptc-seed"
        else "${scriptcNative}/bin/scriptc-native";

      # 4a. Self-hosted native scriptc program + FFI object files (independent of runtimePack
      #     and packages/runtime/src so runtime C edits never re-lower or re-codegen cli.ts).
      scriptcNativeObj = clangStdenv.mkDerivation {
        pname = "scriptc-native-obj";
        version = scriptcVersion;
        dontUnpack = true;
        dontConfigure = true;
        dontStrip = true;
        hardeningDisable = ["all"];

        nativeBuildInputs = [
          node
          llvmPackages.clang
          llvmPackages.llvm
          llvmPackages.lld
          llvmPackages.bintools
          zigPkg
        ];

        buildInputs = darwinBuildInputs;

        buildPhase = ''
          runHook preBuild

          export HOME="$TMPDIR/home"
          export SCRIPTC_CACHE_DIR="$TMPDIR/scriptc-cache"
          mkdir -p "$HOME" "$SCRIPTC_CACHE_DIR" "$TMPDIR/obj-out"

          cores="$NIX_BUILD_CORES"
          if [ -z "$cores" ] || [ "$cores" -lt 1 ] 2>/dev/null; then
            cores="$(nproc 2>/dev/null || getconf _NPROCESSORS_ONLN 2>/dev/null || echo 4)"
          fi

          export PATH="${llvmPackages.clang}/bin:${llvmPackages.llvm}/bin:${llvmPackages.lld}/bin:${llvmPackages.bintools}/bin:${zigPkg}/bin:$PATH"
          export SCRIPTC_CC="${llvmPackages.clang}/bin/clang"
          export SCRIPTC_LINKER="${llvmPackages.clang}/bin/clang"
          export SCRIPTC_NATIVE_HOST_LIBC=1
          export SCRIPTC_NATIVE_PROFILE_USE=""
          export SCRIPTC_NATIVE_PROFILE_STRICT=0
          export SCRIPTC_BOOTSTRAP_COMPILER="${scriptcSeed}/bin/scriptc-seed"
          export SCRIPTC_EMIT_WORKERS="$cores"
          export SCRIPTC_CODEGEN_THREADS="$cores"
          export SCRIPTC_TIMING=1
          (
            cd "${scriptcCompilerJs}/libexec/scriptc"
            "${node}/bin/node" --max-old-space-size=8192 --import tsx \
              scripts/build-native-cli.mts --emit-obj-only "$TMPDIR/obj-out"
          )

          runHook postBuild
        '';

        installPhase = ''
          runHook preInstall
          mkdir -p "$out"
          cp -a "$TMPDIR/obj-out/." "$out/"
          runHook postInstall
        '';
      };

      # 4b. Fast link & staging of self-hosted native scriptc binary against the live runtimePack.
      scriptcNative = clangStdenv.mkDerivation {
        pname = "scriptc-native";
        version = scriptcVersion;
        dontUnpack = true;
        dontConfigure = true;
        dontStrip = true;
        hardeningDisable = ["all"];

        nativeBuildInputs = [
          node
          llvmPackages.clang
          llvmPackages.llvm
          llvmPackages.lld
          llvmPackages.bintools
          zigPkg
        ];

        buildInputs = darwinBuildInputs;

        buildPhase = ''
          runHook preBuild

          export HOME="$TMPDIR/home"
          export SCRIPTC_CACHE_DIR="$TMPDIR/scriptc-cache"
          mkdir -p "$HOME" "$SCRIPTC_CACHE_DIR" "$TMPDIR/dist"

          export PATH="${llvmPackages.clang}/bin:${llvmPackages.llvm}/bin:${llvmPackages.lld}/bin:${llvmPackages.bintools}/bin:${zigPkg}/bin:$PATH"
          export SCRIPTC_CC="${llvmPackages.clang}/bin/clang"
          export SCRIPTC_LINKER="${llvmPackages.clang}/bin/clang"
          export SCRIPTC_NM="${llvmPackages.llvm}/bin/llvm-nm"
          export SCRIPTC_NATIVE_HOST_LIBC=1
          export SCRIPTC_NATIVE_PROFILE_USE=""
          export SCRIPTC_NATIVE_PROFILE_STRICT=0
          export SCRIPTC_RUNTIME_PACK="${runtimePack}"
          export SCRIPTC_TIMING=1
          (
            cd "${scriptcJs}/libexec/scriptc"
            "${node}/bin/node" --max-old-space-size=8192 --import tsx \
              scripts/build-native-cli.mts --link-obj-dir "${scriptcNativeObj}" "$TMPDIR/dist"
          )

          runHook postBuild
        '';

        installPhase = ''
          runHook preInstall

          local dest="$out/libexec/scriptc-native"
          mkdir -p "$dest" "$out/bin"
          cp -a "$TMPDIR/dist/." "$dest/"
          chmod -R u+w "$dest"
          # Drop any intermediate LLVM IR left beside the compiled CLI binary.
          rm -f "$dest/bin/cli.ll"
          # Deduplicate the LLVM helper & wire the single host runtime pack into manifest.
          rm -rf "$dest/lib/llvm/bin"
          ln -s "${llvmHelper}/bin" "$dest/lib/llvm/bin"

          ${lib.concatMapStringsSep "\n" (pkgName: ''
              rm -rf "$dest/lib/${pkgName}"
              mkdir -p "$dest/lib/${pkgName}"
              cp "${scriptcJs}/libexec/scriptc/packages/${pkgName}/package.json" "$dest/lib/${pkgName}/package.json"
              ln -s "${runtimePacks.${pkgName}}/artifacts" "$dest/lib/${pkgName}/artifacts"
              ln -s "${runtimePacks.${pkgName}}/runtime-pack.json" "$dest/lib/${pkgName}/runtime-pack.json"
            '')
            hostRuntimePackNames}

          # Normalize manifest linker to "clang" (resolved via wrapper PATH) and register the host runtime pack.
          "${node}/bin/node" --input-type=module -e '
            import fs from "node:fs";
            const manifestPath = process.argv[1];
            const runtimePacks = JSON.parse(process.argv[2]);
            const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
            manifest.linker = "clang";
            manifest.linker_args = [];
            manifest.runtime_packs = runtimePacks;
            fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
          ' "$dest/bin/scriptc.json" '${builtins.toJSON (map (pkgName: {
              target = runtimePackTargetName pkgName;
              path = "../lib/${pkgName}";
            })
            hostRuntimePackNames)}'

          cat > "$out/bin/scriptc-native" <<EOF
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
          exec "$dest/bin/scriptc" "\$@"
          EOF
          chmod 755 "$out/bin/scriptc-native"
          ln -s scriptc-native "$out/bin/scriptc"

          runHook postInstall
        '';
      };

      # 5a. Precompiled embeddable borrowed-lowering object file (scriptc_embed.o),
      #     independent of runtimePack and packages/runtime/src.
      scriptcEmbedObj = clangStdenv.mkDerivation {
        pname = "scriptc-embed-obj";
        version = scriptcVersion;
        dontUnpack = true;
        dontConfigure = true;
        dontStrip = true;
        hardeningDisable = ["all"];

        nativeBuildInputs = [
          node
          llvmPackages.llvm
          llvmPackages.bintools
        ];

        buildPhase = ''
          runHook preBuild

          export HOME="$TMPDIR/home"
          export SCRIPTC_CACHE_DIR="$TMPDIR/scriptc-cache"
          mkdir -p "$HOME" "$SCRIPTC_CACHE_DIR" "$TMPDIR/embed-obj-out"

          work="$TMPDIR/work"
          cp -a "${scriptcCompilerJs}/libexec/scriptc" "$work"
          chmod -R u+w "$work"
          cp -a "${embedOverlaySrc}/scripts/build-embed-archive.mjs" "$work/scripts/build-embed-archive.mjs"
          mkdir -p "$work/packages/compiler/src"
          cp -a "${embedOverlaySrc}/packages/compiler/src/embed" "$work/packages/compiler/src/embed"
          chmod -R u+w "$work/scripts/build-embed-archive.mjs" "$work/packages/compiler/src/embed"

          cores="$NIX_BUILD_CORES"
          if [ -z "$cores" ] || [ "$cores" -lt 1 ] 2>/dev/null; then
            cores="$(nproc 2>/dev/null || getconf _NPROCESSORS_ONLN 2>/dev/null || echo 4)"
          fi

          export SCRIPTC_EMIT_WORKERS="$cores"
          export SCRIPTC_CODEGEN_THREADS="$cores"
          export SCRIPTC_TIMING=1
          (
            cd "$work"
            "${node}/bin/node" scripts/build-embed-archive.mjs \
              --emit-obj-only \
              --compiler "${embedCompiler}" \
              --out-dir "$TMPDIR/embed-obj-out"
          )

          runHook postBuild
        '';

        installPhase = ''
          runHook preInstall
          mkdir -p "$out"
          cp -a "$TMPDIR/embed-obj-out/." "$out/"
          runHook postInstall
        '';
      };

      # 5b. Fast archive assembly of libscriptc_embed.a against the live runtimePack + runtimeDigest.
      scriptcEmbed = clangStdenv.mkDerivation {
        pname = "scriptc-embed";
        version = scriptcVersion;
        dontUnpack = true;
        dontConfigure = true;
        dontStrip = true;
        hardeningDisable = ["all"];

        nativeBuildInputs = [
          node
          llvmPackages.clang
          llvmPackages.llvm
          llvmPackages.bintools
        ];

        buildInputs = darwinBuildInputs;

        buildPhase = ''
          runHook preBuild

          mkdir -p "$TMPDIR/embed-out"
          "${node}/bin/node" "${embedOverlaySrc}/scripts/build-embed-archive.mjs" \
            --archive-obj "${scriptcEmbedObj}/scriptc_embed.o" \
            --runtime-pack "${runtimePack}" \
            --runtime-src "${runtimeSourcesOnly}" \
            --cc "${llvmPackages.clang}/bin/clang" \
            --ar "${llvmPackages.llvm}/bin/llvm-ar" \
            --nm "${llvmPackages.llvm}/bin/llvm-nm" \
            --out-dir "$TMPDIR/embed-out"

          runHook postBuild
        '';

        installPhase = ''
          runHook preInstall
          mkdir -p "$out"
          cp -a "$TMPDIR/embed-out/." "$out/"
          runHook postInstall
        '';
      };

      # 6. Unified scriptc package: runs self-hosted scriptc-native by default,
      #    falling back to scriptc-js only for --facts (dynamic JS module load),
      #    and keeps libexec/scriptc available for tooling/benchmarks.
      scriptc = pkgs.stdenvNoCC.mkDerivation {
        pname = "scriptc";
        version = scriptcVersion;
        dontUnpack = true;
        dontConfigure = true;
        dontBuild = true;

        installPhase = ''
          runHook preInstall

          mkdir -p "$out/bin" "$out/libexec"
          ln -s "${scriptcJs}/libexec/scriptc" "$out/libexec/scriptc"
          ln -s "${scriptcNative}/libexec/scriptc-native" "$out/libexec/scriptc-native"
          ln -s "${scriptcJs}/bin/scriptc-js" "$out/bin/scriptc-js"
          ln -s "${scriptcNative}/bin/scriptc-native" "$out/bin/scriptc-native"

          cat > "$out/bin/scriptc" <<EOF
          #!${pkgs.runtimeShell}
          set -euo pipefail
          for arg in "\$@"; do
            case "\$arg" in
              --facts|--facts=*|--facts-input|--facts-input=*)
                exec "${scriptcJs}/bin/scriptc-js" "\$@"
                ;;
            esac
          done
          exec "${scriptcNative}/bin/scriptc-native" "\$@"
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
      # Lightweight wrapper over the already-built scriptcNative + scriptcJs that wires extra
      # cross-target runtime packs without recompiling scriptcNative or scriptcJs.
      mkScriptcWithPacks = name: extraPackNames: let
        allPackNames = lib.unique (hostRuntimePackNames ++ extraPackNames);
      in
        pkgs.stdenvNoCC.mkDerivation {
          pname = "scriptc-${name}";
          version = scriptcVersion;
          dontUnpack = true;
          dontConfigure = true;
          dontBuild = true;

          installPhase = ''
            runHook preInstall

            local nat="$out/libexec/scriptc-native"
            mkdir -p "$nat/bin" "$nat/lib" "$out/bin" "$out/libexec"
            ln -s "${scriptcJs}/libexec/scriptc" "$out/libexec/scriptc"
            ln -s "${scriptcJs}/bin/scriptc-js" "$out/bin/scriptc-js"

            for entry in "${scriptcNative}/libexec/scriptc-native"/*; do
              base="$(basename "$entry")"
              if [ "$base" != "bin" ] && [ "$base" != "lib" ]; then
                ln -s "$entry" "$nat/$base"
              fi
            done
            for entry in "${scriptcNative}/libexec/scriptc-native/bin"/*; do
              base="$(basename "$entry")"
              if [ "$base" != "scriptc.json" ]; then
                ln -s "$entry" "$nat/bin/$base"
              fi
            done
            for entry in "${scriptcNative}/libexec/scriptc-native/lib"/*; do
              base="$(basename "$entry")"
              ln -s "$entry" "$nat/lib/$base"
            done

            ${lib.concatMapStringsSep "\n" (pkgName: ''
                if [ ! -e "$nat/lib/${pkgName}" ]; then
                  mkdir -p "$nat/lib/${pkgName}"
                  cp "${./packages}/${pkgName}/package.json" "$nat/lib/${pkgName}/package.json"
                  ln -s "${runtimePacks.${pkgName}}/artifacts" "$nat/lib/${pkgName}/artifacts"
                  ln -s "${runtimePacks.${pkgName}}/runtime-pack.json" "$nat/lib/${pkgName}/runtime-pack.json"
                fi
              '')
              extraPackNames}

            "${node}/bin/node" --input-type=module -e '
              import fs from "node:fs";
              const src = process.argv[1];
              const dst = process.argv[2];
              const packs = JSON.parse(process.argv[3]);
              const manifest = JSON.parse(fs.readFileSync(src, "utf8"));
              manifest.runtime_packs = packs;
              fs.writeFileSync(dst, JSON.stringify(manifest, null, 2) + "\n");
            ' "${scriptcNative}/libexec/scriptc-native/bin/scriptc.json" "$nat/bin/scriptc.json" '${builtins.toJSON (map (pkgName: {
                target = runtimePackTargetName pkgName;
                path = "../lib/${pkgName}";
              })
              allPackNames)}'

            cat > "$out/bin/scriptc-native" <<EOF
            #!${pkgs.runtimeShell}
            set -euo pipefail
            export PATH="${llvmPackages.clang}/bin:${llvmPackages.llvm}/bin:${llvmPackages.lld}/bin:${llvmPackages.bintools}/bin:${zigPkg}/bin:\$PATH"
            export SCRIPTC_TOOLCHAIN="\''${SCRIPTC_TOOLCHAIN:-$nat/bin/scriptc.json}"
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
            exec "$nat/bin/scriptc" "\$@"
            EOF
            chmod 755 "$out/bin/scriptc-native"

            cat > "$out/bin/scriptc" <<EOF
            #!${pkgs.runtimeShell}
            set -euo pipefail
            for arg in "\$@"; do
              case "\$arg" in
                --facts|--facts=*|--facts-input|--facts-input=*)
                  exec "${scriptcJs}/bin/scriptc-js" "\$@"
                  ;;
              esac
            done
            exec "$out/bin/scriptc-native" "\$@"
            EOF
            chmod 755 "$out/bin/scriptc"

            runHook postInstall
          '';
        };

      scriptcLinuxMusl = mkScriptcWithPacks "linux-musl" [
        "runtime-linux-x64-musl"
        "runtime-linux-arm64-musl"
      ];
      scriptcCross = mkScriptcWithPacks "cross" (builtins.attrNames runtimePacks);
    in ({
        inherit scriptc;
        default = scriptc;
        scriptc-compiler-js = scriptcCompilerJs;
        scriptc-js = scriptcJs;
        scriptc-seed = scriptcSeed;
        scriptc-native-obj = scriptcNativeObj;
        scriptc-native = scriptcNative;
        scriptc-embed-obj = scriptcEmbedObj;
        scriptc-embed = scriptcEmbed;
        scriptc-linux-musl = scriptcLinuxMusl;
        scriptc-cross = scriptcCross;
        embed = scriptcEmbed;
        llvm-helper = llvmHelper;
        runtime-pack = runtimePack;
      }
      // runtimePacks));

    devShells = forAllSystems (system: let
      pkgs = nixpkgs.legacyPackages.${system};
      llvmPackages = pkgs.llvmPackages_23;
      zigPkg = mkZigPkg system pkgs;
    in {
      default = pkgs.mkShell {
        packages =
          [
            pkgs.nodejs_24
            pkgs.pnpm_11
            zigPkg
            llvmPackages.clang
            llvmPackages.llvm
            llvmPackages.lld
            pkgs.cmake
            pkgs.ninja
            pkgs.pkg-config
            pkgs.zstd
            pkgs.zlib
          ]
          ++ pkgs.lib.optionals pkgs.stdenv.hostPlatform.isDarwin [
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

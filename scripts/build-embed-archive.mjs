#!/usr/bin/env node
/** Compiles the embeddable borrowed-lowering compiler library (`libscriptc_embed.a`)
 * using the self-hosted native `scriptc` binary and archives it with its exact
 * transitive `workers`-flavor runtime and vendor object closure.
 *
 * Works across all supported Nix host platforms (x86_64-linux, aarch64-linux,
 * aarch64-darwin) with zero Node.js compiler bootstrap. */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const BOOLEAN_FLAGS = new Set(["emit-obj-only"]);

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg?.startsWith("--")) {
      const key = arg.slice(2);
      if (BOOLEAN_FLAGS.has(key)) {
        out[key] = true;
        continue;
      }
      const val = argv[i + 1];
      if (val === undefined) throw new Error(`missing value for ${arg}`);
      out[key] = val;
      i += 1;
    }
  }
  return out;
}

function computeRuntimeSrcDigest(rtSrcDir) {
  const hash = createHash("sha256");
  const files = readdirSync(rtSrcDir)
    .filter((f) => f.endsWith(".c") || f.endsWith(".h"))
    .sort();
  for (const name of files) {
    hash
      .update(name)
      .update("\0")
      .update(readFileSync(join(rtSrcDir, name)))
      .update("\0");
  }
  return hash.digest("hex");
}

function listUndefinedSymbols(nmBin, objPath) {
  const out = execFileSync(nmBin, ["-P", "-u", objPath], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  const syms = [];
  for (const rawLine of out.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split(/\s+/);
    const sym = parts[0];
    const kind = parts[1];
    if (!sym || kind === "w" || kind === "v") continue;
    syms.push(sym);
  }
  return syms;
}

function listDefinedGlobalSymbols(nmBin, objPath) {
  const out = execFileSync(nmBin, ["-P", "-g", "--defined-only", objPath], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  const syms = [];
  for (const rawLine of out.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const sym = line.split(/\s+/)[0];
    if (sym) syms.push(sym);
  }
  return syms;
}

function stripLeadingUnderscore(sym) {
  return sym.startsWith("_") ? sym.slice(1) : sym;
}

/** The digest of the compiled compiler: what names this build of it to the
 * unit stores it reads and writes (packages/compiler/src/embed). */
function computeCompilerDigest(embedObj) {
  const hash = createHash("sha256");
  const chunk = Buffer.allocUnsafe(1 << 22);
  const fd = openSync(embedObj, "r");
  try {
    for (;;) {
      const read = readSync(fd, chunk, 0, chunk.length, null);
      if (read === 0) break;
      hash.update(chunk.subarray(0, read));
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest("hex");
}

function compileRuntimeDigestObject(ccBin, stage, runtimeDigest, compilerDigest, target) {
  if (!/^[0-9a-f]{64}$/.test(runtimeDigest)) {
    throw new Error(`build-embed-archive: invalid runtime digest: ${runtimeDigest}`);
  }
  if (!/^[0-9a-f]{64}$/.test(compilerDigest)) {
    throw new Error(`build-embed-archive: invalid compiler digest: ${compilerDigest}`);
  }
  const cPath = join(stage, "runtime_digest.c");
  const objPath = join(stage, "runtime_digest.o");
  writeFileSync(
    cPath,
    `#include <stddef.h>
#include <stdint.h>
#include <string.h>

static const char SCRIPTC_EMBED_RUNTIME_DIGEST_BYTES[] = "${runtimeDigest}";
static const char SCRIPTC_EMBED_COMPILER_DIGEST_BYTES[] = "${compilerDigest}";

static int32_t copy_digest(const char *digest, size_t len, uint8_t *dst_ptr, size_t dst_size, int32_t cap) {
  if (!dst_ptr || cap <= 0) return 0;
  size_t limit = (size_t)cap < dst_size ? (size_t)cap : dst_size;
  if (len > limit) len = limit;
  memcpy(dst_ptr, digest, len);
  return (int32_t)len;
}

int32_t scriptc_embed_runtime_digest_copy(uint8_t *dst_ptr, size_t dst_size, int32_t cap) {
  return copy_digest(SCRIPTC_EMBED_RUNTIME_DIGEST_BYTES,
                     sizeof(SCRIPTC_EMBED_RUNTIME_DIGEST_BYTES) - 1, dst_ptr, dst_size, cap);
}

int32_t scriptc_embed_compiler_digest_copy(uint8_t *dst_ptr, size_t dst_size, int32_t cap) {
  return copy_digest(SCRIPTC_EMBED_COMPILER_DIGEST_BYTES,
                     sizeof(SCRIPTC_EMBED_COMPILER_DIGEST_BYTES) - 1, dst_ptr, dst_size, cap);
}

void scr_collect_cycles_phase(void);
void scr_cyc_set_growth_cap(long cap);
void scr_cyc_set_nursery_threshold(long threshold);

void scriptc_embed_collect_cycles(void) {
  scr_collect_cycles_phase();
}

__attribute__((constructor)) static void scriptc_embed_configure_cycle_collector(void) {
  scr_cyc_set_nursery_threshold(1024);
  scr_cyc_set_growth_cap(2);
}
`,
  );
  const ccArgs = ["-std=c11", "-O2", "-fno-sanitize=undefined", "-Wall", "-Wextra", "-Werror"];
  if (target) ccArgs.push("-target", target);
  ccArgs.push("-c", cPath, "-o", objPath);
  execFileSync(ccBin, ccArgs, { stdio: "inherit" });
  return objPath;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const emitObjOnly = args["emit-obj-only"] === true;
  const archiveObjArg = args["archive-obj"];
  const compilerBin = resolve(args["compiler"] ?? "scriptc");
  const packRoot = args["runtime-pack"] ? resolve(args["runtime-pack"]) : "";
  const rtSrcDir = resolve(args["runtime-src"] ?? join(ROOT, "packages/runtime/src"));
  const outDir = resolve(args["out-dir"] ?? join(ROOT, ".scriptc/embed"));
  const arBin = args["ar"] ?? "ar";
  const nmBin = args["nm"] ?? "nm";
  const ccBin = args["cc"] ?? process.env["SCRIPTC_CC"] ?? process.env["CC"] ?? "clang";
  const target = args["target"];

  const embedDir = join(ROOT, "packages/compiler/src/embed");
  const entryTs = join(embedDir, "borrowed-lower.ts");
  const ffiJson = join(embedDir, "borrowed-lower.ffi.json");
  const headerH = join(embedDir, "scriptc_embed.h");

  if (emitObjOnly) {
    mkdirSync(outDir, { recursive: true });
    const embedObjOut = join(outDir, "scriptc_embed.o");
    const buildArgs = [
      "build",
      entryTs,
      "--optimization",
      "release",
      "--keep-exports",
      "--export-init",
      "scriptc_embed_init",
      "--ffi",
      ffiJson,
      "--no-dynamic-tier-warning",
      "--no-copy-warning",
      "--no-key-order-warning",
      "--emit=obj",
      "-o",
      embedObjOut,
    ];
    if (target) buildArgs.push("--target", target);
    execFileSync(compilerBin, buildArgs, {
      stdio: "inherit",
      cwd: ROOT,
      env: process.env,
    });
    const objStat = statSync(embedObjOut);
    console.log(
      `build-embed-archive: emitted ${embedObjOut} (${(objStat.size / (1024 * 1024)).toFixed(1)} MB)`,
    );
    return;
  }

  if (!packRoot || !existsSync(join(packRoot, "runtime-pack.json"))) {
    throw new Error(`build-embed-archive: missing runtime-pack.json in ${packRoot}`);
  }

  const runtimeDigest = computeRuntimeSrcDigest(rtSrcDir);

  const stage = mkdtempSync(join(tmpdir(), "scriptc-embed-"));
  try {
    let embedObj;
    if (archiveObjArg) {
      embedObj = resolve(archiveObjArg);
      if (!existsSync(embedObj)) {
        throw new Error(`build-embed-archive: missing --archive-obj ${embedObj}`);
      }
    } else {
      embedObj = join(stage, "scriptc_embed.o");
      const buildArgs = [
        "build",
        entryTs,
        "--optimization",
        "release",
        "--keep-exports",
        "--export-init",
        "scriptc_embed_init",
        "--ffi",
        ffiJson,
        "--no-dynamic-tier-warning",
        "--no-copy-warning",
        "--no-key-order-warning",
        "--emit=obj",
        "-o",
        embedObj,
      ];
      if (target) buildArgs.push("--target", target);

      execFileSync(compilerBin, buildArgs, {
        stdio: "inherit",
        cwd: ROOT,
        env: process.env,
      });
    }

    // Compute exact transitive closure of workers-flavor (-DSCR_WORKERS) runtime & vendor objects.
    const manifest = JSON.parse(readFileSync(join(packRoot, "runtime-pack.json"), "utf8"));
    const compilerDigest = computeCompilerDigest(embedObj);
    const runtimeDigestObj = compileRuntimeDigestObject(
      ccBin,
      stage,
      runtimeDigest,
      compilerDigest,
      target ? manifest?.target?.llvm_triple : undefined,
    );
    const runtimeUnits = manifest?.flavors?.release?.runtime_units;
    if (!Array.isArray(runtimeUnits) || runtimeUnits.length === 0) {
      throw new Error(`build-embed-archive: missing flavors.release.runtime_units in ${packRoot}`);
    }

    const symToObj = new Map();
    const workersObjects = [];
    for (const unit of runtimeUnits) {
      if (!unit || !Array.isArray(unit.variants)) continue;
      let jsOmWorkers = null;
      let exactWorkers = null;
      let fallbackWorkers = null;
      let defaultPath = null;
      for (const variant of unit.variants) {
        if (!variant || typeof variant.path !== "string") continue;
        const when = variant.when && typeof variant.when === "object" ? variant.when : null;
        if (when !== null && when.workers === true) {
          if (fallbackWorkers === null) fallbackWorkers = variant.path;
          const isJsOm =
            when.jsObjectModel === true &&
            Object.entries(when).every(
              ([k, v]) => k === "workers" || k === "jsObjectModel" || v === false,
            );
          if (isJsOm && jsOmWorkers === null) jsOmWorkers = variant.path;
          const isExact = Object.entries(when).every(([k, v]) => k === "workers" || v === false);
          if (isExact && exactWorkers === null) exactWorkers = variant.path;
        } else if (variant.id === "default" && defaultPath === null) {
          defaultPath = variant.path;
        }
      }
      const chosen = jsOmWorkers ?? exactWorkers ?? fallbackWorkers ?? defaultPath;
      if (chosen === null || !chosen.endsWith(".o")) continue;
      const full = join(packRoot, chosen);
      if (existsSync(full)) {
        workersObjects.push({ file: chosen.split("/").pop(), full });
      }
    }
    workersObjects.sort((a, b) => a.file.localeCompare(b.file));
    for (const obj of workersObjects) {
      for (const sym of listDefinedGlobalSymbols(nmBin, obj.full)) {
        if (!symToObj.has(sym)) {
          symToObj.set(sym, { src: obj.full, outName: `rt_${obj.file}` });
        }
      }
    }

    const vendorRoot = join(packRoot, "artifacts/vendor");
    if (existsSync(vendorRoot)) {
      const vendorExtractBase = join(stage, "vendor-objs");
      for (const vendorName of readdirSync(vendorRoot).sort()) {
        const vendorDir = join(vendorRoot, vendorName);
        if (!statSync(vendorDir).isDirectory()) continue;
        for (const entry of readdirSync(vendorDir).sort()) {
          if (!entry.endsWith(".a")) continue;
          const extractDir = join(vendorExtractBase, vendorName, entry.slice(0, -2));
          mkdirSync(extractDir, { recursive: true });
          execFileSync(arBin, ["x", join(vendorDir, entry)], { cwd: extractDir });
          for (const member of readdirSync(extractDir).sort()) {
            if (!member.endsWith(".o")) continue;
            const full = join(extractDir, member);
            for (const sym of listDefinedGlobalSymbols(nmBin, full)) {
              if (!symToObj.has(sym)) {
                symToObj.set(sym, { src: full, outName: `vendor_${vendorName}_${member}` });
              }
            }
          }
        }
      }
    }

    const needed = new Map();
    const missing = [];
    const embedderHelpers = [
      "scr_context_enter",
      "scr_exc_swap_cell",
      "scr_stack_guard_init",
      "scr_bytes_from_ptr",
      "scr_bytes_release",
    ];
    const initialUndef = [
      ...listUndefinedSymbols(nmBin, embedObj),
      ...listUndefinedSymbols(nmBin, runtimeDigestObj),
    ];
    for (const sym of embedderHelpers) {
      if (symToObj.has(sym)) initialUndef.push(sym);
      else if (symToObj.has("_" + sym)) initialUndef.push("_" + sym);
    }
    const visited = new Set(initialUndef);
    const queue = [...initialUndef];
    while (queue.length > 0) {
      const sym = queue.shift();
      if (!sym) continue;
      const provider = symToObj.get(sym);
      if (!provider) {
        const bare = stripLeadingUnderscore(sym);
        if (bare.startsWith("scr_") || bare.startsWith("lre_")) {
          missing.push(sym);
        }
        continue;
      }
      if (needed.has(provider.outName)) continue;
      needed.set(provider.outName, provider.src);
      for (const subSym of listUndefinedSymbols(nmBin, provider.src)) {
        if (!visited.has(subSym)) {
          visited.add(subSym);
          queue.push(subSym);
        }
      }
    }
    if (missing.length > 0) {
      throw new Error(
        `build-embed-archive: unresolved scriptc runtime symbol(s) (${missing.length}): ${missing.slice(0, 20).join(", ")}`,
      );
    }

    const archiveMembersDir = join(stage, "archive-members");
    mkdirSync(archiveMembersDir, { recursive: true });
    const memberPaths = [
      join(archiveMembersDir, "00_scriptc_embed.o"),
      join(archiveMembersDir, "01_runtime_digest.o"),
    ];
    copyFileSync(embedObj, memberPaths[0]);
    copyFileSync(runtimeDigestObj, memberPaths[1]);
    for (const [outName, srcPath] of [...needed.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      for (const def of listDefinedGlobalSymbols(nmBin, srcPath)) {
        if (stripLeadingUnderscore(def) === "main") {
          throw new Error(`build-embed-archive: runtime object ${outName} defines main`);
        }
      }
      const dst = join(archiveMembersDir, outName);
      copyFileSync(srcPath, dst);
      memberPaths.push(dst);
    }

    mkdirSync(join(outDir, "lib"), { recursive: true });
    mkdirSync(join(outDir, "include"), { recursive: true });
    mkdirSync(join(outDir, "share/scriptc-embed"), { recursive: true });

    const archiveOut = join(outDir, "lib/libscriptc_embed.a");
    rmSync(archiveOut, { force: true });
    // Use deterministic archive flags when supported (GNU/LLVM ar `rcsD`, Apple ar `rcs`).
    const arFlags = process.platform === "darwin" ? "rcs" : "rcsD";
    execFileSync(arBin, [arFlags, archiveOut, ...memberPaths], { stdio: "inherit" });

    copyFileSync(headerH, join(outDir, "include/scriptc_embed.h"));
    copyFileSync(ffiJson, join(outDir, "share/scriptc-embed/borrowed-lower.ffi.json"));

    const archiveStat = statSync(archiveOut);
    writeFileSync(
      join(outDir, "share/scriptc-embed/embed-manifest.json"),
      JSON.stringify(
        {
          schema: "scriptc.embed.v1",
          runtime_digest: runtimeDigest,
          compiler_digest: compilerDigest,
          target: target ?? `${process.platform}-${process.arch}`,
          runtime_objects: needed.size,
          archive_bytes: archiveStat.size,
        },
        null,
        2,
      ) + "\n",
    );
    console.log(
      `build-embed-archive: wrote ${archiveOut} (${(archiveStat.size / (1024 * 1024)).toFixed(1)} MB, ${needed.size} runtime objects)`,
    );
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

main();

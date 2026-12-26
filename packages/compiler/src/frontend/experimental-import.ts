/* Provenance of the @scriptc/experimental exports. The package is scriptc's
 * own (packages/experimental): Node.js runs its JavaScript implementation,
 * scriptc builds lower its exports (lowering/lifetime-regions.ts,
 * lowering/intern-tables.ts, lowering/thread-slots.ts) and never compile
 * its body. */
import { dirname, join } from "node:path";
import * as ts from "./ts7/adapter.js";
import { trackedReadFile } from "./input-tracker.js";

export const EXPERIMENTAL_MODULE = "@scriptc/experimental";

export type ExperimentalMember =
  | "LifetimeRegion"
  | "InternTable"
  | "ThreadSlots"
  | "parallelInto"
  | "parallelReduce"
  | "parallelFor"
  | "hostOperation"
  | "setHostOperationHandler"
  | "comptimeHoleU32"
  | "popcnt32"
  | "ctz32"
  | "popcnt64"
  | "ctz64"
  | "probeEnabled"
  | "probeFire"
  | "descriptorWatchOpen"
  | "descriptorWatchOpenWrite"
  | "descriptorWatchArm"
  | "descriptorWatchDisarm"
  | "descriptorWatchClose"
  | "copyFdRange"
  | "preadSync"
  | "flockSync"
  | "FLOCK_SH"
  | "FLOCK_EX"
  | "FLOCK_NB"
  | "FLOCK_UN"
  | "FLOCK_OK"
  | "FLOCK_WOULDBLOCK"
  | "pointerSize"
  | "wasmMemorySize"
  | "wasmMemoryGrow"
  | "wasmLinearMemoryView"
  | "externalBytesView"
  | "updateExternalBytesView"
  | "POSIX_O_RDONLY"
  | "POSIX_O_WRONLY"
  | "POSIX_O_RDWR"
  | "POSIX_O_ACCMODE"
  | "POSIX_O_CREAT"
  | "POSIX_O_EXCL"
  | "POSIX_O_TRUNC"
  | "POSIX_O_APPEND"
  | "POSIX_O_CLOEXEC"
  | "POSIX_O_NONBLOCK"
  | "POSIX_O_NOFOLLOW"
  | "POSIX_O_DIRECTORY"
  | "POSIX_AT_REMOVEDIR"
  | "POSIX_SHUT_RD"
  | "POSIX_SHUT_WR"
  | "POSIX_SHUT_RDWR"
  | "POSIX_POLLIN"
  | "POSIX_POLLOUT"
  | "POSIX_POLLERR"
  | "POSIX_POLLHUP"
  | "POSIX_POLLNVAL"
  | "POSIX_SIG_LATCH_HUP"
  | "POSIX_MFD_CLOEXEC"
  | "POSIX_MFD_ALLOW_SEALING"
  | "POSIX_F_SEAL_SEAL"
  | "POSIX_F_SEAL_SHRINK"
  | "POSIX_F_SEAL_GROW"
  | "POSIX_F_SEAL_WRITE"
  | "POSIX_RLIMIT_CORE"
  | "POSIX_RLIMIT_NOFILE"
  | "POSIX_RLIMIT_MEMLOCK"
  | "POSIX_SIG_LATCH_INT"
  | "POSIX_SIG_LATCH_TERM"
  | "POSIX_STDIO_INHERIT"
  | "POSIX_STDIO_NULL"
  | "POSIX_STDIO_PIPE"
  | "POSIX_SIGHUP"
  | "POSIX_SIGINT"
  | "POSIX_SIGQUIT"
  | "POSIX_SIGKILL"
  | "POSIX_SIGPIPE"
  | "POSIX_SIGALRM"
  | "POSIX_SIGTERM"
  | "POSIX_SIGUSR1"
  | "POSIX_STDIN_FD"
  | "POSIX_STDOUT_FD"
  | "POSIX_STDERR_FD"
  | "posixIsOk"
  | "posixIsErr"
  | "posixAbsPath"
  | "posixVerifyFd"
  | "posixVerifyUnixSocketFd"
  | "posixVerifyUnixListenerFd"
  | "posixVerifyUnixDgramFd"
  | "posixVerifySharedMemFd"
  | "posixVerifyLockFd"
  | "posixVerifyTcpListenerFd"
  | "posixAdoptChildPid"
  | "posixClose"
  | "posixDup"
  | "posixDup2"
  | "posixSetCloexec"
  | "posixGetCloexec"
  | "posixSetNonblock"
  | "posixFcntlGetfl"
  | "posixMemfdCreate"
  | "posixFcntlAddSeals"
  | "posixFcntlGetSeals"
  | "posixSetDumpable"
  | "posixSetrlimit"
  | "posixGetrlimit"
  | "posixRead"
  | "posixWrite"
  | "posixPipeCloexec"
  | "posixOpenFile"
  | "posixUnlink"
  | "posixChmod"
  | "posixFtruncate"
  | "posixGeteuid"
  | "posixGetegid"
  | "posixGetpid"
  | "posixSocketpairUnix"
  | "posixSocketpairUnixDgram"
  | "posixSendtoUnixDgram"
  | "posixBindTcpListener"
  | "posixGetsocknameTcp"
  | "posixGetsocknameUnix"
  | "posixEventfdCreate"
  | "posixPidfdOpen"
  | "posixBindUnixListener"
  | "posixConnectUnix"
  | "posixAcceptUnix"
  | "posixPeerCredUnix"
  | "posixSendmsgUnix"
  | "posixRecvmsgUnix"
  | "posixPeekUnix"
  | "posixShutdownUnix"
  | "posixPollFd"
  | "posixPollFds"
  | "posixShmCreateAnon"
  | "posixMmapShared"
  | "posixMunmapShared"
  | "posixSpawnInheriting"
  | "posixWaitpidNonblock"
  | "posixWaitPidExit"
  | "posixWaitPidRusage"
  | "posixHostAvailableMemoryBytes"
  | "posixProcTreeRssBytes"
  | "posixProcessTableRaw"
  | "posixProcTreeCpuNs"
  | "posixActionTreeSnapshot"
  | "posixProcTreeMetrics"
  | "posixWaitFdOrPidExit"
  | "posixSignalLatchInstall"
  | "posixSignalLatchPoll"
  | "posixSignalLatchOpen"
  | "posixSignalLatchFd"
  | "posixSignalLatchDrain"
  | "posixSignalLatchClose"
  | "posixKill"
  | "posixExecReplace"
  | "posixArgvRaw"
  | "posixGetenv"
  | "posixMlockRaw"
  | "posixMunlockRaw"
  | "posixMadviseDontDumpRaw"
  | "posixExplicitBzero"
  | "posixGetentropyRaw"
  | "posixMonotonicNs"
  | "pwriteSync"
  | "posixFsyncRaw"
  | "posixRenameNoReplaceRaw"
  | "posixCloneFileRaw"
  | "posixOpenatRaw"
  | "posixUnlinkatRaw"
  | "posixMkdiratRaw"
  | "posixRenameRaw"
  | "posixFstatIsFifoRaw"
  | "posixLstatModeUidRaw"
  | "posixPipeCloexecRaw"
  | "posixWritev2Raw"
  | "posixSetsockoptTimevalMsRaw"
  | "posixStatfsRaw"
  | "posixFstatatRaw"
  | "posixFchmodatRaw"
  | "posixFchmodRaw"
  | "posixLinkatRaw"
  | "posixReaddirFdRaw"
  | "posixRenameatRaw"
  | "posixSpawnDup2Raw"
  | "posixOpenptRaw"
  | "rawEnvGet"
  | "rawEnvSet"
  | "rawEnvUnset"
  | "rawEnvPairs"
  | "rawJsonParse"
  | "rawJsonStringify";

const EXPERIMENTAL_MEMBERS: ReadonlyMap<string, ExperimentalMember> = new Map<
  string,
  ExperimentalMember
>(
  (
    [
      "LifetimeRegion",
      "InternTable",
      "ThreadSlots",
      "parallelInto",
      "parallelReduce",
      "parallelFor",
      "hostOperation",
      "setHostOperationHandler",
      "comptimeHoleU32",
      "popcnt32",
      "ctz32",
      "popcnt64",
      "ctz64",
      "probeEnabled",
      "probeFire",
      "descriptorWatchOpen",
      "descriptorWatchOpenWrite",
      "descriptorWatchArm",
      "descriptorWatchDisarm",
      "descriptorWatchClose",
      "copyFdRange",
      "preadSync",
      "flockSync",
      "FLOCK_SH",
      "FLOCK_EX",
      "FLOCK_NB",
      "FLOCK_UN",
      "FLOCK_OK",
      "FLOCK_WOULDBLOCK",
      "pointerSize",
      "wasmMemorySize",
      "wasmMemoryGrow",
      "wasmLinearMemoryView",
      "externalBytesView",
      "updateExternalBytesView",
      "POSIX_O_RDONLY",
      "POSIX_O_WRONLY",
      "POSIX_O_RDWR",
      "POSIX_O_ACCMODE",
      "POSIX_O_CREAT",
      "POSIX_O_EXCL",
      "POSIX_O_TRUNC",
      "POSIX_O_APPEND",
      "POSIX_O_CLOEXEC",
      "POSIX_O_NONBLOCK",
      "POSIX_O_NOFOLLOW",
      "POSIX_O_DIRECTORY",
      "POSIX_AT_REMOVEDIR",
      "POSIX_SHUT_RD",
      "POSIX_SHUT_WR",
      "POSIX_SHUT_RDWR",
      "POSIX_POLLIN",
      "POSIX_POLLOUT",
      "POSIX_POLLERR",
      "POSIX_POLLHUP",
      "POSIX_POLLNVAL",
      "POSIX_SIG_LATCH_HUP",
      "POSIX_MFD_CLOEXEC",
      "POSIX_MFD_ALLOW_SEALING",
      "POSIX_F_SEAL_SEAL",
      "POSIX_F_SEAL_SHRINK",
      "POSIX_F_SEAL_GROW",
      "POSIX_F_SEAL_WRITE",
      "POSIX_RLIMIT_CORE",
      "POSIX_RLIMIT_NOFILE",
      "POSIX_RLIMIT_MEMLOCK",
      "POSIX_SIG_LATCH_INT",
      "POSIX_SIG_LATCH_TERM",
      "POSIX_STDIO_INHERIT",
      "POSIX_STDIO_NULL",
      "POSIX_STDIO_PIPE",
      "POSIX_SIGHUP",
      "POSIX_SIGINT",
      "POSIX_SIGQUIT",
      "POSIX_SIGKILL",
      "POSIX_SIGPIPE",
      "POSIX_SIGALRM",
      "POSIX_SIGTERM",
      "POSIX_SIGUSR1",
      "POSIX_STDIN_FD",
      "POSIX_STDOUT_FD",
      "POSIX_STDERR_FD",
      "posixIsOk",
      "posixIsErr",
      "posixAbsPath",
      "posixVerifyFd",
      "posixVerifyUnixSocketFd",
      "posixVerifyUnixListenerFd",
      "posixVerifyUnixDgramFd",
      "posixVerifySharedMemFd",
      "posixVerifyLockFd",
      "posixVerifyTcpListenerFd",
      "posixAdoptChildPid",
      "posixClose",
      "posixDup",
      "posixDup2",
      "posixSetCloexec",
      "posixGetCloexec",
      "posixSetNonblock",
      "posixFcntlGetfl",
      "posixMemfdCreate",
      "posixFcntlAddSeals",
      "posixFcntlGetSeals",
      "posixSetDumpable",
      "posixSetrlimit",
      "posixGetrlimit",
      "posixRead",
      "posixWrite",
      "posixPipeCloexec",
      "posixOpenFile",
      "posixUnlink",
      "posixChmod",
      "posixFtruncate",
      "posixGeteuid",
      "posixGetegid",
      "posixGetpid",
      "posixSocketpairUnix",
      "posixSocketpairUnixDgram",
      "posixSendtoUnixDgram",
      "posixBindTcpListener",
      "posixGetsocknameTcp",
      "posixGetsocknameUnix",
      "posixEventfdCreate",
      "posixPidfdOpen",
      "posixBindUnixListener",
      "posixConnectUnix",
      "posixAcceptUnix",
      "posixPeerCredUnix",
      "posixSendmsgUnix",
      "posixRecvmsgUnix",
      "posixPeekUnix",
      "posixShutdownUnix",
      "posixPollFd",
      "posixPollFds",
      "posixShmCreateAnon",
      "posixMmapShared",
      "posixMunmapShared",
      "posixSpawnInheriting",
      "posixWaitpidNonblock",
      "posixWaitPidExit",
      "posixWaitPidRusage",
      "posixHostAvailableMemoryBytes",
      "posixProcTreeRssBytes",
      "posixProcessTableRaw",
      "posixProcTreeCpuNs",
      "posixActionTreeSnapshot",
      "posixProcTreeMetrics",
      "posixWaitFdOrPidExit",
      "posixSignalLatchInstall",
      "posixSignalLatchPoll",
      "posixSignalLatchOpen",
      "posixSignalLatchFd",
      "posixSignalLatchDrain",
      "posixSignalLatchClose",
      "posixKill",
      "posixExecReplace",
      "posixArgvRaw",
      "posixGetenv",
      "posixMlockRaw",
      "posixMunlockRaw",
      "posixMadviseDontDumpRaw",
      "posixExplicitBzero",
      "posixGetentropyRaw",
      "posixMonotonicNs",
      "pwriteSync",
      "posixFsyncRaw",
      "posixRenameNoReplaceRaw",
      "posixCloneFileRaw",
      "posixOpenatRaw",
      "posixUnlinkatRaw",
      "posixMkdiratRaw",
      "posixRenameRaw",
      "posixFstatIsFifoRaw",
      "posixLstatModeUidRaw",
      "posixPipeCloexecRaw",
      "posixWritev2Raw",
      "posixSetsockoptTimevalMsRaw",
      "posixStatfsRaw",
      "posixFstatatRaw",
      "posixFchmodatRaw",
      "posixFchmodRaw",
      "posixLinkatRaw",
      "posixReaddirFdRaw",
      "posixRenameatRaw",
      "posixSpawnDup2Raw",
      "posixOpenptRaw",
      "rawEnvGet",
      "rawEnvSet",
      "rawEnvUnset",
      "rawEnvPairs",
      "rawJsonParse",
      "rawJsonStringify",
    ] satisfies readonly ExperimentalMember[]
  ).map((member) => [member, member]),
);

/** The @scriptc/experimental export an identifier resolves to, including
 * through `export { ... }` / `import { ... }` re-export alias chains. */
export function experimentalImportOf(
  program: ts.Program,
  ident: ts.Identifier,
): ExperimentalMember | null {
  const checker = program.getTypeChecker();
  let symbol = checker.getSymbolAtLocation(ident);
  const seen = new Set<ts.Symbol>();
  while (symbol !== undefined && !seen.has(symbol)) {
    seen.add(symbol);
    const decl = symbol.declarations[0];
    if (decl !== undefined && ts.isImportSpecifier(decl)) {
      const importDecl = decl.parent?.parent?.parent;
      if (
        ts.isImportDeclaration(importDecl) &&
        ts.isStringLiteral(importDecl.moduleSpecifier) &&
        importDecl.moduleSpecifier.text === EXPERIMENTAL_MODULE
      ) {
        const member = decl.propertyName?.text ?? decl.name.text;
        return EXPERIMENTAL_MEMBERS.get(member) ?? null;
      }
    } else if (decl !== undefined && ts.isExportSpecifier(decl)) {
      const exportDecl = decl.parent?.parent;
      if (
        ts.isExportDeclaration(exportDecl) &&
        exportDecl.moduleSpecifier !== undefined &&
        ts.isStringLiteral(exportDecl.moduleSpecifier) &&
        exportDecl.moduleSpecifier.text === EXPERIMENTAL_MODULE
      ) {
        const member = decl.propertyName?.text ?? decl.name.text;
        return EXPERIMENTAL_MEMBERS.get(member) ?? null;
      }
    }
    if ((symbol.flags & ts.SymbolFlags.Alias) === 0) break;
    symbol = checker.getImmediateAliasedSymbol(symbol);
  }
  return null;
}

/** Whether `sf` is the package's own declaration file: its directory's
 * package.json names @scriptc/experimental. `known` caches the answer per
 * directory (the caller owns it for one compile). */
export function isExperimentalDeclarationFile(
  sf: ts.SourceFile,
  known: Map<string, boolean>,
): boolean {
  if (!sf.isDeclarationFile) return false;
  const dir = dirname(sf.fileName);
  let answer = known.get(dir);
  if (answer === undefined) {
    const manifest = join(dir, "package.json");
    try {
      const text = trackedReadFile(manifest);
      const data: unknown = text === null ? null : JSON.parse(text);
      answer =
        data !== null &&
        typeof data === "object" &&
        "name" in data &&
        data.name === EXPERIMENTAL_MODULE;
    } catch {
      answer = false;
    }
    known.set(dir, answer);
  }
  return answer;
}

/** The LifetimeRegion member a property access names (`region.run`), by
 * the declaration it resolves to. */
export function lifetimeRegionMemberOf(
  program: ts.Program,
  access: ts.PropertyAccessExpression,
  known: Map<string, boolean>,
): "run" | "release" | null {
  const checker = program.getTypeChecker();
  const symbol = checker.getSymbolAtLocation(access.name);
  const decl = symbol ? symbol.declarations[0] : undefined;
  if (decl === undefined || !ts.isMethodDeclaration(decl)) return null;
  const owner = decl.parent;
  if (
    !ts.isClassDeclaration(owner) ||
    owner.name?.text !== "LifetimeRegion" ||
    !isExperimentalDeclarationFile(ts.getSourceFileOfNode(owner), known)
  )
    return null;
  const name = access.name.text;
  return name === "run" || name === "release" ? name : null;
}

export type InternTableMember = "get" | "has" | "getOrInsert" | "getOrInsertComputed" | "size";

/** The InternTable member a property access names (`table.get`), by the
 * declaration it resolves to. */
export function internTableMemberOf(
  program: ts.Program,
  access: ts.PropertyAccessExpression,
  known: Map<string, boolean>,
): InternTableMember | null {
  const checker = program.getTypeChecker();
  const symbol = checker.getSymbolAtLocation(access.name);
  const decl = symbol ? symbol.declarations[0] : undefined;
  if (
    decl === undefined ||
    !(
      ts.isMethodDeclaration(decl) ||
      ts.isPropertyDeclaration(decl) ||
      ts.isGetAccessorDeclaration(decl)
    )
  )
    return null;
  const owner = decl.parent;
  if (
    !ts.isClassDeclaration(owner) ||
    owner.name?.text !== "InternTable" ||
    !isExperimentalDeclarationFile(ts.getSourceFileOfNode(owner), known)
  )
    return null;
  const name = access.name.text;
  return name === "get" ||
    name === "has" ||
    name === "getOrInsert" ||
    name === "getOrInsertComputed" ||
    name === "size"
    ? name
    : null;
}

export type ThreadSlotsMember = "get" | "has" | "set" | "delete";

/** The ThreadSlots member a property access names (`slots.get`), by the
 * declaration it resolves to. */
export function threadSlotsMemberOf(
  program: ts.Program,
  access: ts.PropertyAccessExpression,
  known: Map<string, boolean>,
): ThreadSlotsMember | null {
  const checker = program.getTypeChecker();
  const symbol = checker.getSymbolAtLocation(access.name);
  const decl = symbol ? symbol.declarations[0] : undefined;
  if (decl === undefined || !ts.isMethodDeclaration(decl)) return null;
  const owner = decl.parent;
  if (
    !ts.isClassDeclaration(owner) ||
    owner.name?.text !== "ThreadSlots" ||
    !isExperimentalDeclarationFile(ts.getSourceFileOfNode(owner), known)
  )
    return null;
  const name = access.name.text;
  return name === "get" || name === "has" || name === "set" || name === "delete" ? name : null;
}

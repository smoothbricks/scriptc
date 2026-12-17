import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, expect, test } from "vitest";
import { EXECUTABLE_RUNTIME_SOURCES } from "../../compiler/src/backend/native-toolchain.js";

const execFileAsync = promisify(execFile);
const sanitize = process.env["SCRIPTC_SAN"] === "1";

let dir = "";
let bin = "";

beforeAll(async () => {
  if (process.platform === "win32") return;
  dir = await mkdtemp(join(tmpdir(), "scriptc-reactor-sync-trap-"));
  bin = join(dir, "reactor-sync-trap");
  await execFileAsync("clang", [
    "-std=c11",
    "-O1",
    "-Wall",
    "-Wextra",
    "-Wno-deprecated-declarations",
    "-pthread",
    ...(sanitize ? ["-fsanitize=address,undefined", "-DSCR_RC_AUDIT"] : []),
    ...(process.platform === "linux" ? ["-D_GNU_SOURCE"] : []),
    join(import.meta.dirname, "scr_reactor_sync_trap.test.c"),
    join(import.meta.dirname, "scr_child_capture.c"),
    join(import.meta.dirname, "scr_child_lifecycle.c"),
    ...EXECUTABLE_RUNTIME_SOURCES.map((name) => join(import.meta.dirname, name)),
    "-lm",
    "-o",
    bin,
  ]);
}, 60_000);

afterAll(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});

test("scr_in_reactor_callback traps sync subprocesses under SCRIPTC_TRAP_REACTOR_SYNC_SUBPROCESS", async () => {
  if (process.platform === "win32") return;
  const { stdout } = await execFileAsync(bin);
  expect(stdout.trim()).toBe("SCR_REACTOR_SYNC_TRAP_OK");
});

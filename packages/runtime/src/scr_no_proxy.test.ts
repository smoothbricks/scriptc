import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, test } from "vitest";

const exec = promisify(execFile);
const srcDir = import.meta.dirname;

function extractFunction(source: string, signature: string): string {
  const start = source.indexOf(signature);
  if (start === -1) {
    throw new Error(`missing function signature: ${signature}`);
  }
  const open = source.indexOf("{", start);
  if (open === -1) {
    throw new Error(`missing opening brace for: ${signature}`);
  }
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    const c = source[i];
    if (c === "{") depth++;
    else if (c === "}") {
      depth--;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`unterminated function body: ${signature}`);
}

test("sf_no_proxy_match and scr_http_no_proxy_matches handle unbracketed/bracketed IPv6 and ports", async () => {
  const fetchSrc = await readFile(join(srcDir, "scr_fetch.c"), "utf8");
  const httpSrc = await readFile(join(srcDir, "scr_http.c"), "utf8");
  const sfSpace = extractFunction(fetchSrc, "static bool sf_no_proxy_space(");
  const sfMatch = extractFunction(fetchSrc, "static bool sf_no_proxy_match(");
  const httpMatch = extractFunction(httpSrc, "static bool scr_http_no_proxy_matches(");

  const dir = await mkdtemp(join(tmpdir(), "scriptc-noproxy-"));
  const cPath = join(dir, "test_no_proxy.c");
  const binPath = join(dir, "test_no_proxy");
  const harness = `
#undef NDEBUG
#include <assert.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

typedef struct {
  const char *data;
  size_t len;
} ScrStr;

static bool scr_http_ci_at(const char *a, const char *b, size_t n) {
  for (size_t i = 0; i < n; i++) {
    unsigned char ca = (unsigned char)a[i];
    unsigned char cb = (unsigned char)b[i];
    if (ca >= 'A' && ca <= 'Z') ca = (unsigned char)(ca - 'A' + 'a');
    if (cb >= 'A' && cb <= 'Z') cb = (unsigned char)(cb - 'A' + 'a');
    if (ca != cb) return false;
  }
  return true;
}

${sfSpace}
${sfMatch}
${httpMatch}

static ScrStr s(const char *lit) {
  ScrStr r = { lit, strlen(lit) };
  return r;
}

static bool sf_check(const char *list, const char *host, int port) {
  ScrStr h = s(host);
  return sf_no_proxy_match(list, &h, port);
}

static bool http_check(const char *list, const char *host, double port) {
  ScrStr l = s(list);
  ScrStr h = s(host);
  return scr_http_no_proxy_matches(&l, &h, port);
}

int main(void) {
  const char *loopback = "localhost,127.0.0.1,::1";
  assert(sf_check(loopback, "localhost", 80));
  assert(sf_check(loopback, "127.0.0.1", 36544));
  assert(sf_check(loopback, "[::1]", 36544));
  assert(sf_check(loopback, "::1", 36544));
  assert(!sf_check(loopback, "example.com", 443));
  assert(!sf_check(loopback, "[::2]", 36544));
  assert(!sf_check("::1", "foo.::1", 80));
  assert(sf_check("[::1]:8080", "[::1]", 8080));
  assert(!sf_check("[::1]:8080", "[::1]", 9090));
  assert(sf_check("FE80::1", "[fe80::1]", 443));
  assert(sf_check("127.0.0.1:8080", "127.0.0.1", 8080));
  assert(!sf_check("127.0.0.1:8080", "127.0.0.1", 9090));
  assert(sf_check(".example.com", "sub.example.com", 443));
  assert(sf_check(".example.com", "example.com", 443));
  assert(sf_check("*", "anything.test", 80));

  assert(http_check(loopback, "localhost", 80));
  assert(http_check(loopback, "127.0.0.1", 36544));
  assert(http_check(loopback, "[::1]", 36544));
  assert(http_check(loopback, "::1", 36544));
  assert(!http_check(loopback, "example.com", 443));
  assert(!http_check(loopback, "[::2]", 36544));
  assert(http_check("[::1]:8080", "[::1]", 8080));
  assert(http_check("[::1]:8080", "::1", 8080));
  assert(!http_check("[::1]:8080", "[::1]", 9090));
  assert(!http_check("[::1]:bad", "[::1]", 8080));
  assert(!http_check("[::1]junk", "[::1]", 8080));
  assert(http_check("FE80::1", "[fe80::1]", 443));
  assert(http_check("127.0.0.1:8080", "127.0.0.1", 8080));
  assert(!http_check("127.0.0.1:8080", "127.0.0.1", 9090));
  assert(http_check(".example.com", "sub.example.com", 443));
  assert(http_check(".example.com", "example.com", 443));
  assert(http_check("*.example.com", "sub.example.com", 443));
  assert(!http_check("*.example.com", "example.com", 443));
  assert(http_check("*", "anything.test", 80));
  return 0;
}
`;
  try {
    await writeFile(cPath, harness, "utf8");
    await exec("clang", [
      "-std=c11",
      "-O0",
      "-g",
      "-Wall",
      "-Wextra",
      "-Werror",
      "-fsanitize=address,undefined",
      cPath,
      "-o",
      binPath,
    ]);
    await exec(binPath);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("sf_on_res_error forwards the error message to sf_reject_failure", async () => {
  const fetchSrc = await readFile(join(srcDir, "scr_fetch.c"), "utf8");
  const body = extractFunction(fetchSrc, "static void sf_on_res_error(");
  expect(body).toContain("sf_reject_failure(t, message);");
  expect(body).not.toContain("(void)message;");
  expect(body).not.toContain('sf_reject(t, "fetch failed");');
});

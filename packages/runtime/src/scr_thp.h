/* scriptc runtime — Linux transparent huge page (THP) policy helpers.
 *
 * Linux's /sys/kernel/mm/transparent_hugepage/defrag controls whether page
 * faults in a VMA advised with MADV_HUGEPAGE enter synchronous direct reclaim
 * and memory compaction (mm/huge_memory.c: alloc_hugepage_direct_gfpmask):
 *
 *   - [always], [madvise], [defer+madvise]: MADV_HUGEPAGE faults run
 *     synchronous direct compaction, stalling short-lived processes for tens
 *     to hundreds of milliseconds when physical memory is fragmented.
 *   - [defer], [never]: MADV_HUGEPAGE faults use non-blocking allocation and
 *     fall back immediately to 4 KiB pages (with async kcompactd for [defer]).
 *
 * Therefore, by default, the runtime only issues MADV_HUGEPAGE when THP is
 * enabled ([always] or [madvise]) AND defrag is non-stalling ([defer] or
 * [never]). Process-wide SCRIPTC_THP (read directly from /proc/self/environ,
 * so it works in .preinit_array before glibc initializes __environ, never
 * touches getenv()/env locks, and is unaffected by worker-local environments)
 * overrides this policy:
 *   - "0" / "off" / "never": never issue MADV_HUGEPAGE.
 *   - "1" / "on" / "always" / "force": issue MADV_HUGEPAGE whenever kernel THP
 *     is enabled ([always] or [madvise]), even if defrag compacts synchronously.
 *   - unset / "" / "auto": automatic defrag-aware policy above.
 *
 * Header-only so standalone units (scr_text_pages.c, scr_alloc.test.c) share
 * one parser with zero extra linkage dependencies and zero heap allocation. */
#ifndef SCR_THP_H
#define SCR_THP_H

#include <stdbool.h>
#include <stddef.h>
#include <string.h>

/* Parses /sys/kernel/mm/transparent_hugepage/enabled into:
 * 'a' ([always]), 'm' ([madvise]), 'n' ([never]), or 0 when unknown. */
static inline char scr_thp_parse_enabled(const char *buf) {
  if (!buf) return 0;
  if (strstr(buf, "[always]")) return 'a';
  if (strstr(buf, "[madvise]")) return 'm';
  if (strstr(buf, "[never]")) return 'n';
  return 0;
}

/* Parses /sys/kernel/mm/transparent_hugepage/defrag into:
 * 'a' ([always]), 'd' ([defer]), 'D' ([defer+madvise]), 'm' ([madvise]),
 * 'n' ([never]), or 0 when unknown. */
static inline char scr_thp_parse_defrag(const char *buf) {
  if (!buf) return 0;
  if (strstr(buf, "[always]")) return 'a';
  if (strstr(buf, "[defer+madvise]")) return 'D';
  if (strstr(buf, "[defer]")) return 'd';
  if (strstr(buf, "[madvise]")) return 'm';
  if (strstr(buf, "[never]")) return 'n';
  return 0;
}

/* Whether Linux performs synchronous direct compaction on MADV_HUGEPAGE faults.
 * Only [defer] ('d') and [never] ('n') avoid synchronous stalls; [always],
 * [madvise], [defer+madvise], and unknown/unreadable (0) fail safe (true). */
static inline bool scr_thp_defrag_sync_stall(char defrag) {
  return defrag != 'd' && defrag != 'n';
}

/* Parses SCRIPTC_THP override: -1 (explicit off), +1 (explicit force), 0 (auto). */
static inline int scr_thp_parse_env(const char *env) {
  if (!env || env[0] == '\0') return 0;
  if (strcmp(env, "0") == 0 || strcmp(env, "off") == 0 || strcmp(env, "never") == 0)
    return -1;
  if (strcmp(env, "1") == 0 || strcmp(env, "on") == 0 || strcmp(env, "always") == 0 ||
      strcmp(env, "force") == 0)
    return 1;
  return 0;
}

/* Single authoritative pure policy decision given parsed kernel modes and
 * SCRIPTC_THP value. */
static inline bool scr_thp_madvise_allowed_from(char enabled, char defrag, const char *env) {
  int ov = scr_thp_parse_env(env);
  if (ov < 0) return false;
  if (enabled != 'a' && enabled != 'm') return false;
  if (ov > 0) return true;
  return !scr_thp_defrag_sync_stall(defrag);
}

#if defined(__linux__)
#include <errno.h>
#include <fcntl.h>
#include <unistd.h>

#ifdef O_CLOEXEC
#define SCR_THP_OPEN_FLAGS (O_RDONLY | O_CLOEXEC)
#else
#define SCR_THP_OPEN_FLAGS O_RDONLY
#endif

/* Reads a short sysfs attribute without heap allocation or env locks. */
static inline bool scr_thp_read_sysfs(const char *path, char *buf, size_t cap) {
  if (!buf || cap < 2) return false;
  int fd;
  do {
    fd = open(path, SCR_THP_OPEN_FLAGS);
  } while (fd < 0 && errno == EINTR);
  if (fd < 0) return false;
  size_t total = 0;
  bool err = false;
  while (total < cap - 1) {
    ssize_t n;
    do {
      n = read(fd, buf + total, cap - 1 - total);
    } while (n < 0 && errno == EINTR);
    if (n < 0) {
      err = true;
      break;
    }
    if (n == 0) break;
    total += (size_t)n;
  }
  close(fd);
  if (err || total == 0) return false;
  buf[total] = '\0';
  return true;
}

/* Streams /proc/self/environ (kernel-initial process environment) looking for
 * exact prefix (e.g. "SCRIPTC_THP="). Zero heap allocation, zero env locks,
 * safe in .preinit_array before glibc initializes __environ, and immune to
 * worker-local environments or concurrent setenv(). */
static inline bool scr_thp_read_proc_env(const char *prefix, size_t plen, char *out, size_t cap) {
  if (!prefix || plen == 0 || !out || cap < 2) return false;
  int fd;
  do {
    fd = open("/proc/self/environ", SCR_THP_OPEN_FLAGS);
  } while (fd < 0 && errno == EINTR);
  if (fd < 0) return false;

  char buf[1024];
  size_t match = 0; /* 0..plen = matched prefix bytes, plen+1 = entry mismatch/overflow */
  size_t vlen = 0;
  bool found = false;
  for (;;) {
    ssize_t n;
    do {
      n = read(fd, buf, sizeof buf);
    } while (n < 0 && errno == EINTR);
    if (n < 0) {
      found = false;
      goto done;
    }
    if (n == 0) break;
    for (ssize_t i = 0; i < n; i++) {
      char ch = buf[i];
      if (ch == '\0') {
        if (match == plen) {
          out[vlen] = '\0';
          found = true;
          goto done;
        }
        match = 0;
        vlen = 0;
      } else if (match < plen) {
        if (ch == prefix[match]) match++;
        else match = plen + 1;
      } else if (match == plen) {
        if (vlen + 1 < cap) out[vlen++] = ch;
        else match = plen + 1; /* longer than any known token; do not truncate */
      }
    }
  }
  if (match == plen) {
    out[vlen] = '\0';
    found = true;
  }
done:
  close(fd);
  return found;
}

static inline char scr_thp_enabled_mode(void) {
  char buf[96];
  if (!scr_thp_read_sysfs("/sys/kernel/mm/transparent_hugepage/enabled", buf, sizeof buf))
    return 0;
  return scr_thp_parse_enabled(buf);
}

static inline char scr_thp_defrag_mode(void) {
  char buf[96];
  if (!scr_thp_read_sysfs("/sys/kernel/mm/transparent_hugepage/defrag", buf, sizeof buf))
    return 0;
  return scr_thp_parse_defrag(buf);
}

static inline bool scr_thp_madvise_allowed_env(const char *env) {
  int ov = scr_thp_parse_env(env);
  if (ov < 0) return scr_thp_madvise_allowed_from(0, 0, env);
  char enabled = scr_thp_enabled_mode();
  char defrag = (ov == 0 && (enabled == 'a' || enabled == 'm')) ? scr_thp_defrag_mode() : 0;
  return scr_thp_madvise_allowed_from(enabled, defrag, env);
}

static inline bool scr_thp_madvise_allowed(void) {
  char env_buf[16];
  const char *env =
      scr_thp_read_proc_env("SCRIPTC_THP=", sizeof "SCRIPTC_THP=" - 1, env_buf, sizeof env_buf)
          ? env_buf
          : NULL;
  return scr_thp_madvise_allowed_env(env);
}
#endif /* __linux__ */

#endif /* SCR_THP_H */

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
 * [never]). SCRIPTC_THP overrides this policy:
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

/* Pure policy decision given parsed kernel modes and SCRIPTC_THP value. */
static inline bool scr_thp_madvise_allowed_from(char enabled, char defrag, const char *env) {
  if (env && env[0] != '\0') {
    if (strcmp(env, "0") == 0 || strcmp(env, "off") == 0 || strcmp(env, "never") == 0)
      return false;
  }
  if (enabled != 'a' && enabled != 'm') return false;
  if (env && env[0] != '\0') {
    if (strcmp(env, "1") == 0 || strcmp(env, "on") == 0 || strcmp(env, "always") == 0 ||
        strcmp(env, "force") == 0)
      return true;
  }
  return !scr_thp_defrag_sync_stall(defrag);
}

#if defined(__linux__)
#include <errno.h>
#include <fcntl.h>
#include <unistd.h>

/* Reads a short sysfs attribute without heap allocation or FD leaks. */
static inline bool scr_thp_read_sysfs(const char *path, char *buf, size_t cap) {
  if (!buf || cap < 2) return false;
  int fd;
  do {
    fd = open(path, O_RDONLY | O_CLOEXEC);
  } while (fd < 0 && errno == EINTR);
  if (fd < 0) return false;
  size_t total = 0;
  while (total < cap - 1) {
    ssize_t n;
    do {
      n = read(fd, buf + total, cap - 1 - total);
    } while (n < 0 && errno == EINTR);
    if (n <= 0) break;
    total += (size_t)n;
  }
  close(fd);
  buf[total] = '\0';
  return total > 0;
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
  if (env && env[0] != '\0') {
    if (strcmp(env, "0") == 0 || strcmp(env, "off") == 0 || strcmp(env, "never") == 0)
      return false;
  }
  char enabled = scr_thp_enabled_mode();
  if (enabled != 'a' && enabled != 'm') return false;
  if (env && env[0] != '\0') {
    if (strcmp(env, "1") == 0 || strcmp(env, "on") == 0 || strcmp(env, "always") == 0 ||
        strcmp(env, "force") == 0)
      return true;
  }
  return !scr_thp_defrag_sync_stall(scr_thp_defrag_mode());
}
#endif /* __linux__ */

#endif /* SCR_THP_H */

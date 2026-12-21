#ifndef DSH_ORIGIN_H
#define DSH_ORIGIN_H
#include <string.h>
#include <strings.h>
#include <arpa/inet.h>

typedef struct { const char *host; size_t len; unsigned port; } https_origin;

static int parse_https_origin(const char *url, int strict, https_origin *out) {
  if (!url || strncasecmp(url, "https://", 8)) return 0;
  const char *start = url + 8, *end = start + strcspn(start, "/?#"), *p = start;
  if (strict && *end && strcmp(end, "/")) return 0;
  if (*p == '[') {
    const char *close = memchr(p, ']', (size_t)(end - p));
    char buf[INET6_ADDRSTRLEN];
    struct in6_addr addr;
    if (!close || (size_t)(close - p) > sizeof(buf)) return 0;
    memcpy(buf, p + 1, close - p - 1);
    buf[close - p - 1] = 0;
    if (inet_pton(AF_INET6, buf, &addr) != 1) return 0;
    p = close + 1;
  } else {
    for (; p < end && *p != ':'; p++) {
      char c = *p;
      if (!(c == '.' || c == '-' || (c >= '0' && c <= '9') ||
            (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z'))) return 0;
    }
  }
  if (p == start) return 0;
  out->host = start;
  out->len = (size_t)(p - start);
  out->port = 443;
  if (p < end) {
    if (*p++ != ':' || p == end) return 0;
    out->port = 0;
    while (p < end) {
      if (*p < '0' || *p > '9') return 0;
      out->port = out->port * 10 + (*p++ - '0');
      if (out->port > 65535) return 0;
    }
  }
  return out->port != 0;
}

static int credential_origin_matches(const char *origin, const char *url) {
  https_origin expected, actual;
  return parse_https_origin(origin, 1, &expected) && parse_https_origin(url, 0, &actual)
      && expected.port == actual.port && expected.len == actual.len
      && !strncasecmp(expected.host, actual.host, expected.len);
}
#endif

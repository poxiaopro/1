#include "origin.h"
#include <assert.h>

int main(void) {
  const char *origin = "https://example.invalid";
  assert(credential_origin_matches(origin, "HTTPS://EXAMPLE.invalid:443/a"));
  assert(credential_origin_matches("https://[::1]:8443", "https://[::1]:8443/a"));
  assert(!credential_origin_matches(NULL, origin));
  assert(!credential_origin_matches("", origin));
  assert(!credential_origin_matches(origin, NULL));
  assert(!credential_origin_matches(origin, "http://example.invalid"));
  assert(!credential_origin_matches(origin, "https://example.invalid:444/path"));
  assert(!credential_origin_matches(origin, "https://example.invalid.evil/a"));
  assert(!credential_origin_matches(origin, "https://example.invalid@evil/a"));
  assert(!credential_origin_matches(origin, "https://example.invalid:65536"));
  assert(!credential_origin_matches(origin, "https://example.invalid:/a"));
  return 0;
}

// dsh_git: libgit2 behind one N-API call, `run(op, args, options)`.
// Every op runs on the libuv thread pool and answers with JSON (plus raw bytes
// for blob contents); engine/runtime/git turns that into git's command line.
#ifndef DSH_GIT_H
#define DSH_GIT_H

#include <stdatomic.h>
#include <stddef.h>
#include <stdint.h>
#include <git2.h>
#include <git2/sys/errors.h>
#include <git2/sys/odb_backend.h>
#include <git2/sys/repository.h>

#define OUTPUT_LIMIT (8u * 1024u * 1024u)
typedef struct {
  _Atomic int cancelled;
  _Atomic int refs;
} cancel_box;

/** A growable byte buffer; JSON output is built in one. */
typedef struct {
  char *p;
  size_t n, cap, limit;
  int failed;
} sb;

void sb_put(sb *b, const char *s, size_t n);
void sb_puts(sb *b, const char *s);
void sb_printf(sb *b, const char *fmt, ...) __attribute__((format(printf, 2, 3)));
void sb_free(sb *b);

// JSON writer: every value is followed by a comma; closing a container drops
// the trailing one. Keys and values are escaped as JSON strings.
void j_open(sb *b, const char *key, char bracket);
void j_close(sb *b, char bracket);
void j_str(sb *b, const char *key, const char *value);
void j_strn(sb *b, const char *key, const char *value, size_t n);
void j_int(sb *b, const char *key, int64_t value);
void j_bool(sb *b, const char *key, int value);
void j_oid(sb *b, const char *key, const git_oid *oid);
void j_sig(sb *b, const char *key, const git_signature *sig);

/** Repository selection and credentials, from the caller's options. */
enum { O_CWD, O_GIT_DIR, O_WORK_TREE, O_INDEX_FILE, O_OBJECT_DIR, O_ALTERNATES, O_USERNAME, O_PASSWORD, O_CRED_ORIGIN, O_COUNT };

typedef struct job {
  char *op;
  char **argv, **values;
  size_t used;
  int argc;
  char *opt[O_COUNT];
  sb out;           // JSON result
  sb data;          // raw bytes, handed back as a Buffer
  int has_data;
  char *error;      // message for the rejection
  char kind[32];    // stable error kind the JS side maps to git's wording
  cancel_box *cancel;
  int credential_attempts;
} job;

static inline int is_cancelled(job *j) {
  return atomic_load_explicit(&j->cancel->cancelled, memory_order_relaxed);
}

// Arguments are "key=value" strings; flags are "key=1".
const char *arg(job *j, const char *key);
int arg_flag(job *j, const char *key);
int arg_int(job *j, const char *key, int fallback);
/** Job-owned slice. Request each repeated key once per operation. */
git_strarray args_all(job *j, const char *key);

/** Fail the job with libgit2's last error (or `fallback`) under `kind`. */
int fail_git(job *j, int code, const char *kind);
int fail(job *j, const char *kind, const char *fmt, ...) __attribute__((format(printf, 3, 4)));

int open_repo(job *j, git_repository **out);
typedef struct {
  sb conflicts;
  job *owner;
  int cancelled;
  int quiet;
} checkout_notes;
void checkout_options(git_checkout_options *opts, checkout_notes *notes, int force);
int diff_within_limit(git_repository *repo, git_diff *diff, int workdir_side);
void remote_callbacks(job *j, git_remote_callbacks *cb);
int resolve_commit(job *j, git_repository *repo, const char *spec, git_commit **out);
/** The identity for new commits: explicit arguments, then config. */
int signature_for(job *j, git_repository *repo, const char *prefix, git_signature **out);

// Shared JSON fragments.
void j_head(sb *b, git_repository *repo);
const char *repo_state_name(int state);
int diff_stats_text(git_diff *diff, git_diff_stats_format_t format, sb *out);

typedef int (*op_fn)(job *j);
op_fn find_op(const char *name);

#define REQUIRE_ARG(key) do { \
  const char *required = arg(j, key); \
  if (!required || !*required) return fail(j, "usage", "missing %s", key); \
} while (0)

#define TRY(x)                                   \
  do {                                           \
    int _rc = (x);                               \
    if (_rc < 0) {                               \
      rc = fail_git(j, _rc, "git");              \
      goto done;                                 \
    }                                            \
  } while (0)

#define TRY_AS(x, k)                             \
  do {                                           \
    int _rc = (x);                               \
    if (_rc < 0) {                               \
      rc = fail_git(j, _rc, k);                  \
      goto done;                                 \
    }                                            \
  } while (0)

#endif

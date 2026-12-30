// What each statement of every SQLite connection of this process reads, counted by SQLite itself: an extension that Bun
// loads into one connection and that then follows each one opened later, on whichever thread (counter.ts). It changes
// nothing a statement does. Built without SQLite's headers: `api` is its table of functions for extensions, whose order
// never changes (sqlite3ext.h), and the two structs below are of its public file layer (sqlite3.h).
#include <pthread.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static void *const *api;
#define CALL(at, type, ...) ((type(*)(__VA_ARGS__))api[at])
#define sqlite3_libversion CALL(66, const char *, void)
#define sqlite3_vfs_find CALL(141, void *, const char *)
#define sqlite3_sql CALL(153, const char *, void *)
#define sqlite3_db_status CALL(165, int, void *, int, int *, int *, int)
#define sqlite3_stmt_status CALL(170, int, void *, int, int)
#define sqlite3_auto_extension CALL(192, int, void *)
#define sqlite3_trace_v2 CALL(214, int, void *, unsigned, void *, void *)
enum { CACHE_HIT = 7, CACHE_MISS = 8, VM_STEP = 4, TRACE_STMT = 1, TRACE_PROFILE = 2, TRACE_ROW = 4 };
enum { OPEN_MAIN_DB = 0x100, OPEN_WAL = 0x80000, PAGE = 4096, OK_LOAD_PERMANENTLY = 256 };

typedef struct File { const struct Methods *methods; } File;
typedef struct Methods {
  int version;
  int (*close)(File *);
  int (*read)(File *, void *, int, int64_t);
  int (*write)(File *, const void *, int, int64_t);
  void *others[15];
} Methods;
typedef struct Vfs {
  int version, file_size, path_length;
  struct Vfs *next;
  const char *name;
  void *data;
  int (*open)(struct Vfs *, const char *, File *, int, int *);
} Vfs;

// A page is counted where it is taken from: the connection's cache, or a file. A large value's own pages are read past the
// cache, so the cache's counts alone would leave out most of a long message. A checkpoint copies pages from the log to the
// file, one read for one write, which no statement asked for.
static __thread long page_reads, page_copies, rows;

static struct Kind { const Methods *before; Methods now; } kinds[8];
static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;
static int (*open_before)(Vfs *, const char *, File *, int, int *);

static const Methods *before(File *file) { return ((const struct Kind *)((const char *)file->methods - offsetof(struct Kind, now)))->before; }
static int counted_read(File *file, void *to, int amount, int64_t at) {
  if (amount == PAGE) page_reads++;
  return before(file)->read(file, to, amount, at);
}
static int counted_write(File *file, const void *from, int amount, int64_t at) {
  if (amount == PAGE) page_copies++;
  return before(file)->write(file, from, amount, at);
}
static int counted_open(Vfs *vfs, const char *name, File *file, int flags, int *out) {
  int result = open_before(vfs, name, file, flags, out);
  if (result != 0 || !file->methods || !(flags & (OPEN_MAIN_DB | OPEN_WAL))) return result;
  pthread_mutex_lock(&lock);
  for (int at = 0; at < 16; at++) {
    struct Kind *kind = &kinds[at / 2];
    int main_db = (flags & OPEN_MAIN_DB) != 0;
    if (at % 2 != main_db) continue;
    if (kind->before && (kind->before != file->methods || (kind->now.write == counted_write) != main_db)) continue;
    if (!kind->before) {
      kind->now = *file->methods;
      kind->now.read = counted_read;
      if (main_db) kind->now.write = counted_write;
      kind->before = file->methods;
    }
    file->methods = &kind->now;
    break;
  }
  pthread_mutex_unlock(&lock);
  return result;
}

static char *noted;
static size_t used, room;
static int noting;

// Under the lock.
static void add(const char *text, size_t length) {
  if (used + length + 1 > room) {
    room = (used + length + 1) * 2;
    noted = realloc(noted, room);
    if (!noted) abort();
  }
  memcpy(noted + used, text, length);
  used += length;
  noted[used] = 0;
}

static int traced(unsigned what, void *db, void *statement, void *unused) {
  (void)unused;
  if (what == TRACE_ROW) return rows++, 0;
  int hit = 0, miss = 0, most = 0;
  sqlite3_db_status(db, CACHE_HIT, &hit, &most, 1);
  sqlite3_db_status(db, CACHE_MISS, &miss, &most, 1);
  int steps = sqlite3_stmt_status(statement, VM_STEP, 1);
  long read = page_reads - page_copies;
  page_reads = page_copies = 0;
  if (what == TRACE_STMT) return rows = 0;
  const char *sql = sqlite3_sql(statement);
  if (!sql) return 0;
  char counts[96];
  // An in-memory store has no file to read from: a miss is a page too.
  int length = snprintf(counts, sizeof counts, "%d\x1f%ld\x1f%ld\x1f", steps, (long)hit + (read > miss ? read : miss), rows);
  pthread_mutex_lock(&lock);
  if (noting) {
    add(counts, length);
    add(sql, strlen(sql));
    add("\x1e", 1);
  }
  pthread_mutex_unlock(&lock);
  return 0;
}

static int follow(void *db, char **error, void *const *functions) {
  (void)error;
  api = functions;
  return sqlite3_trace_v2(db, TRACE_STMT | TRACE_PROFILE | TRACE_ROW, (void *)traced, db);
}

int sqlite3_extension_init(void *db, char **error, void *const *functions) {
  api = functions;
  Vfs *vfs = sqlite3_vfs_find(0);
  if (vfs->open != counted_open) {
    open_before = vfs->open;
    vfs->open = counted_open;
  }
  sqlite3_auto_extension((void *)follow);
  (void)error;
  (void)db;
  return OK_LOAD_PERMANENTLY;
}

/** The version of the SQLite whose table of functions this got: not Bun's, and the table was read wrongly. */
const char *reads_version(void) { return sqlite3_libversion(); }

/** Begins to note the statements, or ends it; what was noted before goes. */
void reads_note(int on) {
  pthread_mutex_lock(&lock);
  noting = on;
  used = 0;
  if (noted) noted[0] = 0;
  pthread_mutex_unlock(&lock);
}

/** The statements noted, `steps, pages, rows, text` each. Read it once noting has ended. */
const char *reads_noted(void) { return noted ? noted : ""; }

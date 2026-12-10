/* license */
#include <stdio.h>
#ifndef FOO_H
#define FOO_H

#define XDL_MIN(a, b) ((a) < (b) ? (a): \
	(b))
#define EMPTY
#undef EMPTY

struct foo;
struct bar { int x; };
union u { int a; char b; };
enum color { RED, GREEN };
enum { ANON1, ANON2 };
typedef struct s_xpparam {
	unsigned long flags;
} xpparam_t, *xpparam_p;
typedef int (*xdl_fn)(void *priv, int n);
struct baz { int y; } baz_instance;

static int counter = 0, *ptr;
extern const char *names[];
static int (*handler)(int) = NULL;
int foo(int a);
static void *alloc_thing(size_t n);
int (*get_handler(int which))(int);

/*
 * Doc comment for xdl_recs_cmp.
 */
static int xdl_recs_cmp(diffdata_t *dd1, long off1, long lim1,
			xdalgoenv_t *xenv)
{
	return 0;
}
// line comment
// second line
char *
gnu_style(void)
{
	return NULL;
}

int knr(a, b)
	int a;
	char *b;
{
	return a;
}

int (*get_handler(int which))(int)
{
	return handler;
}

#ifdef WIN32
static int plat(void) { return 1; } /* trailing */
#elif defined(__APPLE__)
static int plat(void) { return 2; }
#else
static int plat(void) { return 3; }
#endif

#if defined(A) && B
int in_if;
#endif

NORETURN void die(const char *err, ...) __attribute__((format (printf, 1, 2)));
static inline __attribute__((always_inline)) int attr_fn(void) { return 0; }
DEFINE_THING(foo, bar);
MACRO_NO_SEMI(x)
int after_macro(void) { for_each_item(i, list) { x(); } return 0; }
int a; int b;
#ifdef __cplusplus
extern "C" {
#endif
int in_extern_c(void);
#ifdef __cplusplus
}
#endif
#endif /* FOO_H */

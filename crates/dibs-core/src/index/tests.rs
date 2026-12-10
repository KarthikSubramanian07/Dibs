use super::*;

const SAMPLE_C: &str = include_str!("../../tests/fixtures/sample.c");
const SAMPLE_PY: &str = include_str!("../../tests/fixtures/sample.py");
const SAMPLE_RS: &str = include_str!("../../tests/fixtures/sample.rs");
const SAMPLE_GO: &str = include_str!("../../tests/fixtures/sample.go");
const SAMPLE_TS: &str = include_str!("../../tests/fixtures/sample.ts");
const SAMPLE_JS: &str = include_str!("../../tests/fixtures/sample.js");

/// Ids without the path, the file entity left out.
fn names(index: &FileIndex) -> Vec<&str> {
    index.entities[1..]
        .iter()
        .map(|e| e.id.split_once('#').unwrap().1)
        .collect()
}

fn entity<'a>(index: &'a FileIndex, short: &str) -> &'a Entity {
    let id = format!("{}#{short}", index.path);
    index
        .entity(&id)
        .unwrap_or_else(|| panic!("no entity {id}"))
}

fn text<'a>(index: &FileIndex, src: &'a str, short: &str) -> &'a str {
    let e = entity(index, short);
    &src[e.start_byte..e.end_byte]
}

/// The invariants every index must satisfy, whatever the input.
pub(crate) fn check_invariants(index: &FileIndex, src: &[u8]) {
    let mut pos = 0;
    let mut rebuilt = Vec::new();
    for chunk in &index.chunks {
        assert_eq!(
            chunk.start, pos,
            "{}: chunks must be contiguous",
            index.path
        );
        assert!(
            chunk.end > chunk.start,
            "{}: chunks must not be empty",
            index.path
        );
        rebuilt.extend_from_slice(&src[chunk.start..chunk.end]);
        if let Some(i) = chunk.entity {
            let e = &index.entities[i];
            assert_eq!((e.start_byte, e.end_byte), (chunk.start, chunk.end));
        }
        pos = chunk.end;
    }
    assert_eq!(pos, src.len(), "{}: chunks must cover the file", index.path);
    assert_eq!(
        rebuilt, src,
        "{}: chunks must reproduce the file",
        index.path
    );

    let mut ids = HashSet::new();
    let mut last_start = 0;
    for (i, e) in index.entities.iter().enumerate() {
        assert!(ids.insert(&e.id), "{}: duplicate id {}", index.path, e.id);
        assert!(e.start_byte <= e.end_byte && e.end_byte <= src.len());
        assert!(e.start_line >= 1 && e.start_line <= e.end_line, "{}", e.id);
        assert!(e.sig_hash.starts_with("b3:") && e.sig_hash.len() == 67);
        assert!(e.body_hash.starts_with("b3:") && e.body_hash.len() == 67);
        if i > 0 {
            assert!(
                e.start_byte >= last_start,
                "{}: entities in source order",
                index.path
            );
            last_start = e.start_byte;
        }
    }
    assert_eq!(index.entities[0].id, file_entity_id(&index.path));
}

#[test]
fn c_sample_entities() {
    let index = index_file("sample.c", SAMPLE_C.as_bytes());
    check_invariants(&index, SAMPLE_C.as_bytes());
    assert_eq!(
        names(&index),
        [
            "macro:FOO_H",
            "macro:XDL_MIN",
            "macro:EMPTY",
            "decl:foo",
            "type:bar",
            "type:u",
            "type:color",
            "type:xpparam_t",
            "type:xdl_fn",
            "var:baz_instance",
            "var:counter",
            "var:names",
            "var:handler",
            "decl:foo~2",
            "decl:alloc_thing",
            "decl:get_handler",
            "fn:xdl_recs_cmp",
            "fn:gnu_style",
            "fn:knr",
            "fn:get_handler",
            "fn:plat",
            "fn:plat~2",
            "fn:plat~3",
            "var:in_if",
            "decl:die",
            "fn:attr_fn",
            "fn:after_macro",
            "var:a",
            "var:b",
            "decl:in_extern_c",
        ]
    );
    // The preprocessor structure of the sample (an `extern "C"` block split
    // over two conditionals) confuses the grammar inside, not at file level.
    assert_eq!(index.parse.structural_errors, 0);
}

#[test]
fn c_declarator_chains() {
    let src = "\
char *returns_pointer(void) { return 0; }
int (*returns_fn_pointer(int which))(int) { return 0; }
int (*pointer_to_fn)(int);
int *(*table[4])(void);
int (plain)(int a) { return a; }
void proto(int);
char **proto_pp(void);
typedef void handler_fn(int);
typedef struct node *node_p;
";
    let index = index_file("d.c", src.as_bytes());
    check_invariants(&index, src.as_bytes());
    assert_eq!(
        names(&index),
        [
            "fn:returns_pointer",
            "fn:returns_fn_pointer",
            "var:pointer_to_fn",
            "var:table",
            "fn:plain",
            "decl:proto",
            "decl:proto_pp",
            "type:handler_fn",
            "type:node_p",
        ]
    );
}

#[test]
fn c_macro_wrapped_declarations_are_named_by_the_wrapped_name() {
    let src = "\
#define API_FUNC(x) (*x)
int API_FUNC(Module_Alloc)(int size);
void API_FUNC(Module_Free)(void *p);
int API_FUNC(Module_Len)(const char *s);
";
    let index = index_file("m.h", src.as_bytes());
    check_invariants(&index, src.as_bytes());
    assert_eq!(
        names(&index),
        [
            "macro:API_FUNC",
            "decl:Module_Alloc",
            "decl:Module_Free",
            "decl:Module_Len",
        ]
    );
}

#[test]
fn c_old_style_definition_keeps_parameter_declarations_in_the_signature() {
    let before = "int knr(a, b)\n\tint a;\n\tchar *b;\n{\n\treturn a;\n}\n";
    let after = "int knr(a, b)\n\tint a;\n\tlong *b;\n{\n\treturn a;\n}\n";
    let x = index_file("k.c", before.as_bytes());
    let y = index_file("k.c", after.as_bytes());
    assert_eq!(names(&x), ["fn:knr"]);
    assert_ne!(entity(&x, "fn:knr").sig_hash, entity(&y, "fn:knr").sig_hash);
}

#[test]
fn c_comment_directly_above_belongs_to_the_entity() {
    let src = "\
/* file comment */

/*
 * Doc for f.
 */
static int f(void)
{
\treturn 0;
}
// one
// two
int g(void) { return 1; } /* trailing */
/* detached */

int h;
";
    let index = index_file("c.c", src.as_bytes());
    check_invariants(&index, src.as_bytes());
    assert!(text(&index, src, "fn:f").starts_with("/*\n * Doc for f.\n */\nstatic int f"));
    assert_eq!(
        text(&index, src, "fn:g"),
        "// one\n// two\nint g(void) { return 1; } /* trailing */\n"
    );
    assert_eq!(text(&index, src, "var:h"), "int h;\n");
    assert_eq!(entity(&index, "fn:f").start_line, 3);
    assert_eq!(entity(&index, "fn:f").end_line, 9);
    // The gaps are the file comment with its blank line, and the detached
    // comment with its blank line.
    let gaps: Vec<&str> = index
        .chunks
        .iter()
        .filter(|c| c.entity.is_none())
        .map(|c| &src[c.start..c.end])
        .collect();
    assert_eq!(gaps, ["/* file comment */\n\n", "/* detached */\n\n"]);
}

#[test]
fn c_struct_definition_includes_its_semicolon() {
    let src = "struct point {\n\tint x;\n};\nstruct opaque;\nenum { A, B };\n";
    let index = index_file("s.c", src.as_bytes());
    check_invariants(&index, src.as_bytes());
    assert_eq!(names(&index), ["type:point", "decl:opaque"]);
    assert_eq!(
        text(&index, src, "type:point"),
        "struct point {\n\tint x;\n};\n"
    );
}

#[test]
fn c_macro_with_continuation_lines_is_one_entity() {
    let src = "#define MIN(a, b) ((a) < (b) ? \\\n\t(a) : (b))\n#define ONE 1\n";
    let index = index_file("m.h", src.as_bytes());
    check_invariants(&index, src.as_bytes());
    assert_eq!(
        text(&index, src, "macro:MIN"),
        "#define MIN(a, b) ((a) < (b) ? \\\n\t(a) : (b))\n"
    );
    assert_eq!(entity(&index, "macro:MIN").end_line, 2);
    assert_eq!(entity(&index, "macro:ONE").start_line, 3);
}

#[test]
fn c_conditional_branches_get_numbered_duplicates() {
    let src = "\
#ifdef A
int f(void) { return 1; }
#elif defined(B)
int f(void) { return 2; }
#else
int f(void) { return 3; }
#endif
";
    let index = index_file("p.c", src.as_bytes());
    check_invariants(&index, src.as_bytes());
    assert_eq!(names(&index), ["fn:f", "fn:f~2", "fn:f~3"]);
    assert_eq!(text(&index, src, "fn:f~2"), "int f(void) { return 2; }\n");
    assert_eq!(entity(&index, "fn:f~3").name, "f");
}

#[test]
fn c_two_entities_on_one_line_split_between_them() {
    let src = "int a; int b;\n";
    let index = index_file("l.c", src.as_bytes());
    check_invariants(&index, src.as_bytes());
    assert_eq!(text(&index, src, "var:a"), "int a;");
    assert_eq!(text(&index, src, "var:b"), "int b;\n");
}

#[test]
fn edge_shapes_still_tile() {
    for src in [
        "",
        "\n",
        "int a;",
        "int a;\r\nint b;\r\n",
        "\n\n\nint a;\n\n\n",
        "}{)(;;",
        "\u{feff}int a;\n",
    ] {
        let index = index_file("e.c", src.as_bytes());
        check_invariants(&index, src.as_bytes());
    }
    let crlf = "int a;\r\nint b;\r\n";
    let index = index_file("e.c", crlf.as_bytes());
    assert_eq!(text(&index, crlf, "var:a"), "int a;\r\n");
}

#[test]
fn bytes_that_are_not_utf8_do_not_break_the_index() {
    let src = b"/* caf\xe9 */\nint a;\n\xff\xfe\nint b;\n";
    let index = index_file("b.c", src);
    check_invariants(&index, src);
    assert!(index.entity("b.c#var:a").is_some());
}

#[test]
fn a_file_without_a_grammar_has_only_the_file_entity() {
    let src = "# Title\n\nSome text.\n";
    let index = index_file("README.md", src.as_bytes());
    check_invariants(&index, src.as_bytes());
    assert_eq!(index.language, None);
    assert_eq!(index.entities.len(), 1);
    let file = index.file_entity();
    assert_eq!(file.id, "README.md#file:*");
    assert_eq!((file.start_line, file.end_line), (1, 3));
    assert_eq!(file.body_hash, hash::b3(src.as_bytes()));
}

#[test]
fn body_change_keeps_the_signature_hash() {
    let a = index_file("f.c", b"static int f(int a)\n{\n\treturn a;\n}\n");
    let b = index_file("f.c", b"static int f(int a)\n{\n\treturn a + 1;\n}\n");
    let c = index_file("f.c", b"static   int\nf(int\ta)\n{\n\treturn a;\n}\n");
    let d = index_file("f.c", b"static int f(long a)\n{\n\treturn a;\n}\n");
    let (a, b, c, d) = (
        entity(&a, "fn:f"),
        entity(&b, "fn:f"),
        entity(&c, "fn:f"),
        entity(&d, "fn:f"),
    );
    assert_eq!(a.sig_hash, b.sig_hash);
    assert_ne!(a.body_hash, b.body_hash);
    assert_eq!(
        a.sig_hash, c.sig_hash,
        "runs of whitespace in a signature count as one space"
    );
    assert_ne!(a.sig_hash, d.sig_hash);
}

#[test]
fn any_change_to_a_type_or_macro_is_a_signature_change() {
    let a = index_file(
        "t.h",
        b"/* doc */\ntypedef struct { int x; } t;\n#define N 1\n",
    );
    let b = index_file(
        "t.h",
        b"/* doc */\ntypedef struct { long x; } t;\n#define N 2\n",
    );
    let c = index_file(
        "t.h",
        b"/* new doc */\ntypedef struct { int x; } t;\n#define N 1\n",
    );
    assert_ne!(entity(&a, "type:t").sig_hash, entity(&b, "type:t").sig_hash);
    assert_ne!(
        entity(&a, "macro:N").sig_hash,
        entity(&b, "macro:N").sig_hash
    );
    // The comment is part of the entity text, not of its signature.
    assert_eq!(entity(&a, "type:t").sig_hash, entity(&c, "type:t").sig_hash);
    assert_ne!(
        entity(&a, "type:t").body_hash,
        entity(&c, "type:t").body_hash
    );
}

#[test]
fn hashes_survive_edits_elsewhere_in_the_file() {
    let a = index_file(
        "f.c",
        b"int f(void) { return 1; }\n\nint g(void) { return 2; }\n",
    );
    let b = index_file(
        "f.c",
        b"#include <x.h>\n\nint added(void) { return 0; }\n\nint f(void) { return 1; }\n\n\nint g(void) { return 2; }\n",
    );
    for short in ["fn:f", "fn:g"] {
        assert_eq!(entity(&a, short).body_hash, entity(&b, short).body_hash);
        assert_eq!(entity(&a, short).sig_hash, entity(&b, short).sig_hash);
    }
    assert_ne!(
        a.file_entity().body_hash,
        b.file_entity().body_hash,
        "an include was added"
    );
}

#[test]
fn file_entity_hash_ignores_entities_and_blank_lines() {
    let a = index_file("f.c", b"#include <x.h>\nint f(void) { return 1; }\n");
    let b = index_file(
        "f.c",
        b"#include <x.h>\n\n\nint f(void) { return 2; }\n\nint g;\n",
    );
    assert_eq!(a.file_entity().body_hash, b.file_entity().body_hash);
}

#[test]
fn locate_finds_the_innermost_entity() {
    let index = index_file("sample.py", SAMPLE_PY.as_bytes());
    assert_eq!(index.locate(1).id, "sample.py#file:*");
    assert_eq!(index.locate(9).id, "sample.py#fn:f", "the comment above f");
    assert_eq!(index.locate(12).id, "sample.py#fn:f");
    assert_eq!(
        index.locate(17).id,
        "sample.py#class:Foo",
        "the class header"
    );
    assert_eq!(index.locate(22).id, "sample.py#method:Foo.__init__");
    assert_eq!(index.locate(31).id, "sample.py#file:*");
    assert_eq!(index.locate(9999).id, "sample.py#file:*");
}

#[test]
fn python_sample_entities() {
    let index = index_file("sample.py", SAMPLE_PY.as_bytes());
    check_invariants(&index, SAMPLE_PY.as_bytes());
    assert_eq!(
        names(&index),
        [
            "var:X",
            "var:Y",
            "fn:f",
            "fn:g",
            "class:Foo",
            "var:Foo.attr",
            "method:Foo.__init__",
            "method:Foo.val",
            "class:Foo.Inner",
        ]
    );
    assert_eq!(
        text(&index, SAMPLE_PY, "fn:f"),
        "# comment for f\n@decorator\ndef f(a, b=2) -> int:\n    return a\n"
    );
    assert_eq!(
        text(&index, SAMPLE_PY, "method:Foo.val"),
        "    @property\n    def val(self):\n        return f(self.x)\n"
    );
}

#[test]
fn a_container_changes_only_when_its_own_text_does() {
    let base = "class A:\n    \"\"\"Doc.\"\"\"\n\n    def f(self):\n        return 1\n";
    let member_changed = "class A:\n    \"\"\"Doc.\"\"\"\n\n    def f(self):\n        return 2\n\n    def g(self):\n        pass\n";
    let doc_changed = "class A:\n    \"\"\"New doc.\"\"\"\n\n    def f(self):\n        return 1\n";
    let base_changed = "class A(B):\n    \"\"\"Doc.\"\"\"\n\n    def f(self):\n        return 1\n";
    let hashes = |src: &str| {
        let index = index_file("a.py", src.as_bytes());
        check_invariants(&index, src.as_bytes());
        let e = entity(&index, "class:A");
        (e.sig_hash.clone(), e.body_hash.clone())
    };
    assert_eq!(hashes(base), hashes(member_changed));
    assert_eq!(hashes(base).0, hashes(doc_changed).0);
    assert_ne!(hashes(base).1, hashes(doc_changed).1);
    assert_ne!(hashes(base).0, hashes(base_changed).0);
}

#[test]
fn rust_sample_entities() {
    let index = index_file("sample.rs", SAMPLE_RS.as_bytes());
    check_invariants(&index, SAMPLE_RS.as_bytes());
    assert_eq!(
        names(&index),
        [
            "type:Foo",
            "type:E",
            "type:Alias",
            "var:N",
            "var:S",
            "macro:m",
            "type:T",
            "class:Foo",
            "method:Foo.new",
            "var:Foo.K",
            "class:Foo.Display",
            "method:Foo.Display.fmt",
            "class:Bar",
            "method:Bar.b",
            "fn:free",
            "class:inner",
            "method:inner.nested",
        ]
    );
    assert_eq!(
        text(&index, SAMPLE_RS, "type:Foo"),
        "/// Doc for Foo.\n#[derive(Debug)]\npub struct Foo { x: i32 }\n"
    );
}

#[test]
fn go_sample_entities() {
    let index = index_file("sample.go", SAMPLE_GO.as_bytes());
    check_invariants(&index, SAMPLE_GO.as_bytes());
    assert_eq!(
        names(&index),
        [
            "var:A",
            "var:B",
            "var:V",
            "type:T",
            "type:U",
            "type:I",
            "fn:F",
            "method:T.Method",
            "method:T.Value",
            "fn:G",
        ]
    );
}

#[test]
fn typescript_and_javascript_sample_entities() {
    let ts = index_file("sample.ts", SAMPLE_TS.as_bytes());
    check_invariants(&ts, SAMPLE_TS.as_bytes());
    assert_eq!(
        names(&ts),
        [
            "var:A",
            "var:b",
            "fn:arrow",
            "fn:f",
            "fn:g",
            "class:Foo",
            "var:Foo.x",
            "method:Foo.constructor",
            "method:Foo.method",
            "method:Foo.s",
            "method:Foo.v",
            "class:Abs",
            "method:Abs.m",
            "type:I",
            "type:T",
            "type:E",
            "fn:d",
        ]
    );
    let js = index_file("sample.js", SAMPLE_JS.as_bytes());
    check_invariants(&js, SAMPLE_JS.as_bytes());
    assert_eq!(
        names(&js),
        [
            "var:A",
            "fn:fn2",
            "fn:f",
            "class:Foo",
            "method:Foo.constructor",
            "method:Foo.m",
            "method:Foo.s",
            "method:Foo.#p",
            "class:Baz",
        ]
    );
}

#[test]
fn refs_name_other_entities_of_the_same_run() {
    let header = "#define XDL_MIN(a, b) ((a) < (b) ? (a) : (b))\n#define TWICE(x) XDL_MIN(x, x)\ntypedef struct s_rec rec_t;\nint helper(int);\n";
    let source = "\
static int local(int v) { return v; }
int helper(int v)
{
\trec_t *r = 0;
\tint unrelated = local(v);
\treturn XDL_MIN(unrelated, helper(v - 1));
}
";
    let mut files = vec![
        index_file("x.h", header.as_bytes()),
        index_file("x.c", source.as_bytes()),
    ];
    resolve_refs(&mut files);
    let helper = files[1].entity("x.c#fn:helper").unwrap();
    // Sorted, deduplicated, without the entity's own name and without
    // names that are not entities (`unrelated`, `v`, `r`).
    assert_eq!(helper.refs, ["XDL_MIN", "local", "rec_t"]);
    let twice = files[0].entity("x.h#macro:TWICE").unwrap();
    assert_eq!(twice.refs, ["XDL_MIN"], "names inside a macro body count");

    let edges = coupling_edges(&files);
    let edge = |from: &str, to: &str| Edge {
        from: from.into(),
        to: to.into(),
    };
    assert!(edges.contains(&edge("x.c#fn:helper", "x.h#macro:XDL_MIN")));
    assert!(edges.contains(&edge("x.c#fn:helper", "x.c#fn:local")));
    assert!(edges.contains(&edge("x.c#fn:helper", "x.h#type:rec_t")));
    assert!(edges.contains(&edge("x.h#macro:TWICE", "x.h#macro:XDL_MIN")));
    assert!(!edges.iter().any(|e| e.from == e.to));
}

#[test]
fn a_single_file_run_resolves_against_itself() {
    let mut files = vec![index_file(
        "a.py",
        b"def a():\n    return b()\n\ndef b():\n    return 1\n",
    )];
    resolve_refs(&mut files);
    assert_eq!(files[0].entity("a.py#fn:a").unwrap().refs, ["b"]);
    assert!(files[0].entity("a.py#fn:b").unwrap().refs.is_empty());
}

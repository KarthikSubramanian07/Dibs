use std::process::Command;

use super::*;

fn merge(path: &str, base: &str, ours: &str, theirs: &str) -> MergeOutcome {
    merge_files(
        path,
        base.as_bytes(),
        ours.as_bytes(),
        theirs.as_bytes(),
        &MergeOptions::default(),
    )
}

fn text(outcome: &MergeOutcome) -> &str {
    std::str::from_utf8(&outcome.merged).unwrap()
}

/// What `git merge-file -p` makes of the same three versions: the text and
/// the number of conflicts.
fn git_merge_file(base: &str, ours: &str, theirs: &str) -> (String, i32) {
    let dir = tempfile::tempdir().unwrap();
    for (name, content) in [("base", base), ("ours", ours), ("theirs", theirs)] {
        std::fs::write(dir.path().join(name), content).unwrap();
    }
    let out = Command::new("git")
        .current_dir(dir.path())
        .args(["merge-file", "-p", "ours", "base", "theirs"])
        .output()
        .expect("git runs");
    let code = out.status.code().unwrap();
    assert!((0..128).contains(&code), "git merge-file failed");
    (String::from_utf8(out.stdout).unwrap(), code)
}

const BASE: &str = "\
#include <stdio.h>

int first(void)
{
\treturn 1;
}

int second(void)
{
\tint x = 2;
\tint y = 3;
\tint z = 4;
\treturn x + y + z;
}

int third(void)
{
\treturn 3;
}
";

#[test]
fn two_sides_add_different_functions_at_the_same_place() {
    let ours = BASE.replace(
        "int third",
        "int from_ours(void)\n{\n\treturn 10;\n}\n\nint third",
    );
    let theirs = BASE.replace(
        "int third",
        "int from_theirs(void)\n{\n\treturn 20;\n}\n\nint third",
    );
    let (_, git_conflicts) = git_merge_file(BASE, &ours, &theirs);
    assert!(git_conflicts > 0, "a line merge conflicts here");

    let outcome = merge("a.c", BASE, &ours, &theirs);
    assert!(outcome.clean, "{:?}", outcome.conflicts);
    let expected = BASE.replace(
        "int third",
        "int from_ours(void)\n{\n\treturn 10;\n}\n\nint from_theirs(void)\n{\n\treturn 20;\n}\n\nint third",
    );
    assert_eq!(
        text(&outcome),
        expected,
        "both kept, ours first, one blank line between"
    );
    assert_eq!(outcome.stats.taken_ours, 1);
    assert_eq!(outcome.stats.taken_theirs, 1);
    assert!(!outcome.stats.fallback_whole_file);
}

#[test]
fn two_sides_append_different_functions_at_the_end_of_the_file() {
    let ours = format!("{BASE}\nint from_ours(void)\n{{\n\treturn 10;\n}}\n");
    let theirs = format!("{BASE}\nint from_theirs(void)\n{{\n\treturn 20;\n}}\n");
    assert!(git_merge_file(BASE, &ours, &theirs).1 > 0);
    let outcome = merge("a.c", BASE, &ours, &theirs);
    assert!(outcome.clean);
    assert_eq!(
        text(&outcome),
        format!(
            "{BASE}\nint from_ours(void)\n{{\n\treturn 10;\n}}\n\nint from_theirs(void)\n{{\n\treturn 20;\n}}\n"
        )
    );
}

#[test]
fn both_edit_different_functions_that_touch() {
    // No blank line between the two functions, so the edits are on adjacent
    // lines and a line merge calls that a conflict.
    let base = "int a(void) { return 1; }\nint b(void) { return 2; }\nint c(void) { return 3; }\n";
    let ours = base.replace("return 1;", "return 100;");
    let theirs = base.replace("return 2;", "return 200;");
    assert!(
        git_merge_file(base, &ours, &theirs).1 > 0,
        "a line merge conflicts here"
    );

    let outcome = merge("a.c", base, &ours, &theirs);
    assert!(outcome.clean);
    assert_eq!(
        text(&outcome),
        "int a(void) { return 100; }\nint b(void) { return 200; }\nint c(void) { return 3; }\n"
    );
    assert_eq!(
        (outcome.stats.taken_ours, outcome.stats.taken_theirs),
        (1, 1)
    );
}

#[test]
fn one_side_moves_a_function_and_the_other_edits_it() {
    let moved = "\
#include <stdio.h>

int second(void)
{
\tint x = 2;
\tint y = 3;
\tint z = 4;
\treturn x + y + z;
}

int third(void)
{
\treturn 3;
}

int first(void)
{
\treturn 1;
}
";
    let edited = BASE.replace("return 1;", "return 11;");
    let expected = moved.replace("return 1;", "return 11;");
    let (_, git_conflicts) = git_merge_file(BASE, moved, &edited);
    assert!(
        git_conflicts > 0,
        "a line merge sees a deletion against an edit"
    );

    let strict = MergeOptions {
        line_rescue: false,
        ..MergeOptions::default()
    };
    for options in [MergeOptions::default(), strict] {
        let outcome = merge_files(
            "a.c",
            BASE.as_bytes(),
            moved.as_bytes(),
            edited.as_bytes(),
            &options,
        );
        assert!(outcome.clean, "{:?}", outcome.conflicts);
        assert_eq!(text(&outcome), expected, "moved and edited");
        assert_eq!(outcome.stats.order_changes, 1);
        assert_eq!(outcome.stats.taken_theirs, 1);
        assert!(!outcome.stats.fallback_whole_file);

        // The same with the sides swapped.
        let outcome = merge_files(
            "a.c",
            BASE.as_bytes(),
            edited.as_bytes(),
            moved.as_bytes(),
            &options,
        );
        assert!(outcome.clean);
        assert_eq!(text(&outcome), expected);
    }
}

#[test]
fn both_edit_the_same_function_on_different_lines() {
    let ours = BASE.replace("int x = 2;", "int x = 20;");
    let theirs = BASE.replace("int z = 4;", "int z = 40;");
    let (git_text, git_conflicts) = git_merge_file(BASE, &ours, &theirs);
    assert_eq!(git_conflicts, 0, "a line merge is clean here");

    let outcome = merge("a.c", BASE, &ours, &theirs);
    assert!(outcome.clean);
    assert_eq!(
        text(&outcome),
        git_text,
        "and the entity merge gives the same text"
    );
    assert_eq!(outcome.stats.line_merged, 1);
}

#[test]
fn both_edit_the_same_line() {
    let ours = BASE.replace("int y = 3;", "int y = 30;");
    let theirs = BASE.replace("int y = 3;", "int y = 300;");
    let (git_text, git_conflicts) = git_merge_file(BASE, &ours, &theirs);
    assert_eq!(git_conflicts, 1);

    let outcome = merge("a.c", BASE, &ours, &theirs);
    assert!(!outcome.clean);
    assert_eq!(
        outcome.conflicts,
        [Conflict {
            entity: "a.c#fn:second".to_string(),
            reason: reason::SAME_LINES.to_string()
        }]
    );
    assert_eq!(outcome.stats.conflicted, 1);
    assert_eq!(
        text(&outcome),
        git_text,
        "the conflict block is the one git writes"
    );
    assert!(
        text(&outcome)
            .contains("<<<<<<< ours\n\tint y = 30;\n=======\n\tint y = 300;\n>>>>>>> theirs\n")
    );
}

#[test]
fn a_deletion_and_an_edit_of_the_same_function_conflict() {
    let ours = BASE.replace("int third(void)\n{\n\treturn 3;\n}\n", "");
    let theirs = BASE.replace("return 3;", "return 33;");
    let outcome = merge("a.c", BASE, &ours, &theirs);
    assert!(!outcome.clean);
    assert_eq!(outcome.conflicts[0].entity, "a.c#fn:third");
    assert_eq!(outcome.conflicts[0].reason, reason::DELETED_AND_CHANGED);
    assert!(
        text(&outcome).contains(
            "<<<<<<< ours\n=======\nint third(void)\n{\n\treturn 33;\n}\n>>>>>>> theirs\n"
        )
    );

    // A deletion against an untouched function is just a deletion.
    let outcome = merge("a.c", BASE, &ours, BASE);
    assert!(outcome.clean);
    assert_eq!(text(&outcome), ours);
}

#[test]
fn the_same_function_added_in_two_places_with_different_bodies_conflicts() {
    let ours = BASE.replace(
        "int third",
        "int added(void)\n{\n\treturn 1;\n}\n\nint third",
    );
    let theirs = format!("{BASE}\nint added(void)\n{{\n\treturn 2;\n}}\n");
    let (git_text, git_conflicts) = git_merge_file(BASE, &ours, &theirs);
    assert_eq!(git_conflicts, 0, "a line merge is clean");
    assert_eq!(
        git_text.matches("int added(void)").count(),
        2,
        "and defines the function twice"
    );

    let outcome = merge("a.c", BASE, &ours, &theirs);
    assert!(!outcome.clean, "the entity merge does not let that through");
    assert_eq!(
        outcome.conflicts,
        [Conflict {
            entity: "a.c#fn:added".to_string(),
            reason: reason::ADDED_TWICE.to_string()
        }]
    );
    assert!(!outcome.stats.rescued_by_line_merge);
    assert_eq!(
        text(&outcome).matches("int added(void)").count(),
        1,
        "one block, at the first place"
    );
    assert!(
        text(&outcome)
            .contains("<<<<<<< ours\n\treturn 1;\n=======\n\treturn 2;\n>>>>>>> theirs\n")
    );
}

#[test]
fn the_same_function_added_in_two_places_with_the_same_body_is_kept_once() {
    let ours = BASE.replace(
        "int third",
        "int added(void)\n{\n\treturn 1;\n}\n\nint third",
    );
    let theirs = format!("{BASE}\nint added(void)\n{{\n\treturn 1;\n}}\n");
    let (git_text, git_conflicts) = git_merge_file(BASE, &ours, &theirs);
    assert_eq!(git_conflicts, 0);
    assert_eq!(
        git_text.matches("int added(void)").count(),
        2,
        "a line merge defines it twice"
    );

    let outcome = merge("a.c", BASE, &ours, &theirs);
    assert!(outcome.clean, "{:?}", outcome.conflicts);
    assert_eq!(text(&outcome).matches("int added(void)").count(), 1);
    assert_eq!(outcome.stats.identical, 1);
    assert!(!outcome.stats.fallback_whole_file);
    assert!(
        text(&outcome).starts_with(&ours),
        "kept at the first of the two places"
    );
}

#[test]
fn the_same_function_added_at_the_same_place_is_kept_once() {
    let ours = BASE.replace(
        "int third",
        "int added(void)\n{\n\treturn 1;\n}\n\nint third",
    );
    let outcome = merge("a.c", BASE, &ours, &ours);
    assert!(outcome.clean);
    assert_eq!(text(&outcome), ours);
    assert_eq!(outcome.stats.identical, 1);
}

#[test]
fn a_rename_and_a_body_edit_are_rescued_by_the_line_merge() {
    let ours = BASE.replace("int second(void)", "int renamed(void)");
    let theirs = BASE.replace("int z = 4;", "int z = 40;");
    let (git_text, git_conflicts) = git_merge_file(BASE, &ours, &theirs);
    assert_eq!(git_conflicts, 0);

    let outcome = merge("a.c", BASE, &ours, &theirs);
    assert!(outcome.clean);
    assert_eq!(text(&outcome), git_text);
    assert!(outcome.stats.rescued_by_line_merge && outcome.stats.fallback_whole_file);

    // Without the rescue the entity merge reports what it sees: one side
    // deleted `second`, the other changed it.
    let strict = MergeOptions {
        line_rescue: false,
        ..MergeOptions::default()
    };
    let outcome = merge_files(
        "a.c",
        BASE.as_bytes(),
        ours.as_bytes(),
        theirs.as_bytes(),
        &strict,
    );
    assert!(!outcome.clean);
    assert_eq!(outcome.conflicts[0].reason, reason::DELETED_AND_CHANGED);
}

#[test]
fn changes_to_the_text_between_entities_merge_by_lines() {
    let ours = BASE.replace(
        "#include <stdio.h>\n",
        "#include <stdio.h>\n#include <stdlib.h>\n",
    );
    let theirs = BASE.replace("return 1;", "return 11;");
    let outcome = merge("a.c", BASE, &ours, &theirs);
    assert!(outcome.clean);
    assert_eq!(text(&outcome), ours.replace("return 1;", "return 11;"));

    // Both sides add an include on the same line: that is a real conflict,
    // in the entity merge as in a line merge.
    let theirs = BASE.replace(
        "#include <stdio.h>\n",
        "#include <stdio.h>\n#include <string.h>\n",
    );
    assert!(git_merge_file(BASE, &ours, &theirs).1 > 0);
    let outcome = merge("a.c", BASE, &ours, &theirs);
    assert!(!outcome.clean);
    assert_eq!(
        outcome.conflicts,
        [Conflict {
            entity: "a.c#file:*".to_string(),
            reason: reason::SAME_PLACE.to_string()
        }]
    );
    assert!(text(&outcome).contains(
        "<<<<<<< ours\n#include <stdlib.h>\n=======\n#include <string.h>\n>>>>>>> theirs\n"
    ));
}

#[test]
fn a_new_function_stays_on_its_side_of_a_preprocessor_line() {
    let base = "#ifdef A\nint a(void) { return 1; }\n#endif\nint z(void) { return 0; }\n";
    let inside = base.replace("#endif\n", "int in(void) { return 2; }\n#endif\n");
    let outside = base.replace("#endif\n", "#endif\nint out(void) { return 3; }\n");
    let expected = "#ifdef A\nint a(void) { return 1; }\nint in(void) { return 2; }\n#endif\nint out(void) { return 3; }\nint z(void) { return 0; }\n";
    for (ours, theirs) in [(&inside, &outside), (&outside, &inside)] {
        let outcome = merge("a.c", base, ours, theirs);
        assert!(outcome.clean);
        assert_eq!(text(&outcome), expected);
    }
}

#[test]
fn a_method_and_a_function_added_at_the_end_of_a_class_keep_their_blocks() {
    // In Python the end of a class is only a change of indentation, so a
    // method added at the end of the class and a function added after the
    // class are insertions at the same position. The method must come
    // first, or it would no longer be in its class.
    let base = "class A:\n    def f(self):\n        return 1\n";
    let method = format!("{base}\n    def g(self):\n        return 2\n");
    let function = format!("{base}\n\ndef h():\n    return 3\n");
    let expected = format!("{method}\n\ndef h():\n    return 3\n");
    for (ours, theirs) in [(&method, &function), (&function, &method)] {
        assert!(
            git_merge_file(base, ours, theirs).1 > 0,
            "a line merge conflicts"
        );
        let outcome = merge("a.py", base, ours, theirs);
        assert!(outcome.clean, "{:?}", outcome.conflicts);
        assert_eq!(text(&outcome), expected);
        assert!(!outcome.stats.fallback_whole_file);
    }

    // Two methods at the same position: ours first.
    let other = format!("{base}\n    def k(self):\n        return 4\n");
    let outcome = merge("a.py", base, &method, &other);
    assert!(outcome.clean);
    assert_eq!(
        text(&outcome),
        format!(
            "{base}\n    def g(self):\n        return 2\n\n    def k(self):\n        return 4\n"
        )
    );
}

#[test]
fn a_method_that_a_line_merge_would_move_into_another_block_is_a_conflict() {
    // The two insertions are on different lines, so a line merge is clean.
    // It puts the function between the class and the new method, and the
    // method becomes a function nested in it. That still parses.
    let base = "class A:\n    def f(self):\n        return 1\n\n\n\nx = 1\n";
    let method = base.replace(
        "\n\n\nx = 1",
        "\n\n\n    def g(self):\n        return 2\n\n\n\nx = 1",
    );
    let function = base.replace("\n\n\nx = 1", "\ndef h():\n    return 3\n\n\nx = 1");
    let (git_text, git_conflicts) = git_merge_file(base, &method, &function);
    assert_eq!(git_conflicts, 0);
    let nested = crate::index_file("a.py", git_text.as_bytes());
    assert!(
        nested.entity("a.py#method:A.g").is_none(),
        "the line merge lost the method"
    );

    let outcome = merge("a.py", base, &method, &function);
    assert!(!outcome.clean);
    assert_eq!(
        outcome.conflicts,
        [Conflict {
            entity: "a.py#file:*".to_string(),
            reason: reason::WRONG_ENTITIES.to_string()
        }]
    );
    assert!(outcome.stats.fallback_whole_file && !outcome.stats.rescued_by_line_merge);
}

#[test]
fn two_methods_of_one_class_edited_on_touching_lines() {
    let base = "class A:\n    def f(self):\n        return 1\n    def g(self):\n        return 2\n";
    let ours = base.replace("return 1", "return 10");
    let theirs = base.replace("def g(self):", "def g(self, x):");
    assert!(git_merge_file(base, &ours, &theirs).1 > 0);
    let outcome = merge("a.py", base, &ours, &theirs);
    assert!(outcome.clean);
    assert_eq!(
        text(&outcome),
        "class A:\n    def f(self):\n        return 10\n    def g(self, x):\n        return 2\n"
    );
}

#[test]
fn a_result_that_does_not_parse_is_a_conflict() {
    // Each side closes the same unbalanced brace in its own function, in a
    // way that parses on its own. Hand-built, because the entity merge of
    // real edits keeps entities whole. The check is exercised directly.
    let clean = ParseReport {
        error_nodes: 0,
        structural_errors: 0,
    };
    let broken = ParseReport {
        error_nodes: 2,
        structural_errors: 0,
    };
    assert!(!parses_no_worse(&broken, &[clean, clean, clean]));
    assert!(parses_no_worse(&broken, &[clean, broken, clean]));
    assert!(parses_no_worse(&broken, &[broken, broken, broken]));
    let four = ParseReport {
        error_nodes: 4,
        structural_errors: 0,
    };
    assert!(
        parses_no_worse(&four, &[clean, broken, broken]),
        "errors of both sides may add up"
    );
    assert!(
        !parses_no_worse(&four, &[broken, broken, broken]),
        "but the base ones count once"
    );
    let structural = ParseReport {
        error_nodes: 1,
        structural_errors: 1,
    };
    assert!(!parses_no_worse(&structural, &[broken, broken, broken]));
}

#[test]
fn a_file_without_a_grammar_is_merged_by_lines() {
    let base = "one\ntwo\nthree\nfour\nfive\n";
    let outcome = merge(
        "notes.txt",
        base,
        &base.replace("one", "ONE"),
        &base.replace("five", "FIVE"),
    );
    assert!(outcome.clean);
    assert_eq!(text(&outcome), "ONE\ntwo\nthree\nfour\nFIVE\n");
    assert!(outcome.stats.fallback_whole_file);
    assert_eq!(outcome.stats.entities_total, 0);

    let outcome = merge(
        "notes.txt",
        base,
        &base.replace("two", "2"),
        &base.replace("two", "II"),
    );
    assert!(!outcome.clean);
    assert_eq!(
        outcome.conflicts,
        [Conflict {
            entity: "notes.txt#file:*".to_string(),
            reason: reason::SAME_LINES.to_string()
        }]
    );
}

#[test]
fn a_file_that_does_not_parse_at_file_level_is_merged_by_lines() {
    let base = "int a(void) { return 1; }\n}}} stray\nint b(void) { return 2; }\n";
    let ours = base.replace("return 1;", "return 10;");
    let outcome = merge("a.c", base, &ours, base);
    assert!(outcome.clean);
    assert_eq!(text(&outcome), ours);
    assert!(outcome.stats.fallback_whole_file);
}

#[test]
fn both_sides_moving_the_same_function_to_different_places_conflicts() {
    let f = |name: &str, n: u32| format!("int {name}(void) {{ return {n}; }}\n");
    let file = |order: &str| {
        let parts: Vec<String> = order
            .chars()
            .map(|c| f(&c.to_string(), c as u32 - 'a' as u32))
            .collect();
        parts.join("\n")
    };
    let (base, ours, theirs) = (file("abcde"), file("bcade"), file("bcdea"));
    let outcome = merge("a.c", &base, &ours, &theirs);
    assert!(!outcome.clean, "no order honors both moves");
    let conflict = Conflict {
        entity: "a.c#fn:a".to_string(),
        reason: reason::MOVED_TWICE.to_string(),
    };
    assert_eq!(outcome.conflicts, [conflict.clone(), conflict]);
    let merged = text(&outcome);
    assert!(merged.contains(&format!(
        "<<<<<<< ours\n{}=======\n>>>>>>> theirs\n",
        f("a", 0)
    )));
    assert!(merged.contains(&format!(
        "<<<<<<< ours\n=======\n{}>>>>>>> theirs\n",
        f("a", 0)
    )));
    for other in ["b", "c", "d", "e"] {
        assert_eq!(merged.matches(&format!("int {other}(void)")).count(), 1);
    }

    // Both moving it to the same place is no conflict.
    let outcome = merge("a.c", &base, &ours, &ours);
    assert!(outcome.clean);
    assert_eq!(text(&outcome), ours);
}

#[test]
fn identities_hold_on_the_sample() {
    let ours = BASE.replace("return 1;", "return 11;");
    for (b, o, t, expected) in [
        (BASE, ours.as_str(), BASE, ours.as_str()),
        (BASE, BASE, ours.as_str(), ours.as_str()),
        (BASE, ours.as_str(), ours.as_str(), ours.as_str()),
        ("", ours.as_str(), "", ours.as_str()),
        (BASE, "", BASE, ""),
    ] {
        let outcome = merge("a.c", b, o, t);
        assert!(outcome.clean);
        assert_eq!(text(&outcome), expected);
    }
}

#[test]
fn stats_count_each_entity_once() {
    let ours = BASE
        .replace("return 1;", "return 11;")
        .replace("int x = 2;", "int x = 20;");
    let theirs = BASE
        .replace("return 3;", "return 33;")
        .replace("int z = 4;", "int z = 40;");
    let outcome = merge("a.c", BASE, &ours, &theirs);
    assert!(outcome.clean);
    assert_eq!(
        outcome.stats,
        MergeStats {
            entities_total: 3,
            taken_ours: 1,
            taken_theirs: 1,
            line_merged: 1,
            ..MergeStats::default()
        }
    );
}

#[test]
fn stats_serialize_with_the_documented_field_names() {
    let json = serde_json::to_value(MergeStats::default()).unwrap();
    let mut keys: Vec<&str> = json
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    keys.sort_unstable();
    assert_eq!(
        keys,
        [
            "conflicted",
            "entities_total",
            "fallback_whole_file",
            "identical",
            "line_merged",
            "order_changes",
            "rescued_by_line_merge",
            "taken_ours",
            "taken_theirs",
        ]
    );
}

/// Redis declares its module API as `int API(Name)(...)`. An insertion on
/// one side and an edit further down on the other must not collide just
/// because the declarations were told apart by position.
#[test]
fn macro_wrapped_declarations_merge_like_named_ones() {
    let base = "\
int API(Alloc)(int size);
int API(Free)(void *p);
int API(Len)(const char *s);
";
    let ours = "\
int API(Alloc)(int size);
int API(Calloc)(int n, int size);
int API(Free)(void *p);
int API(Len)(const char *s);
";
    let theirs = "\
int API(Alloc)(int size);
int API(Free)(void *p);
long API(Len)(const char *s);
";
    let out = merge("m.h", base, ours, theirs);
    assert!(out.clean, "{:?}", out.conflicts);
    assert_eq!(
        text(&out),
        "\
int API(Alloc)(int size);
int API(Calloc)(int n, int size);
int API(Free)(void *p);
long API(Len)(const char *s);
"
    );
}

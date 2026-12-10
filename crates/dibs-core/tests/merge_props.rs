//! Property tests for the entity merge, on generated C and Python files.
//!
//! A file is a list of entities with separators between them. An edit
//! script changes bodies and signatures, adds and deletes entities, and
//! moves them. The properties are the ones a three-way merge must have,
//! plus the promise the rest of the system relies on: changes with disjoint
//! footprints merge without a conflict.

use std::collections::{BTreeMap, BTreeSet};

use dibs_core::merge::reason;
use dibs_core::{Change, MergeOptions, footprint_of_files, index_file, merge_files};
use proptest::prelude::*;

/// One entity of a generated file. `text` ends with a newline.
#[derive(Clone, Debug)]
struct Part {
    name: String,
    text: String,
    /// Blank lines after this entity.
    gap: usize,
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Lang {
    C,
    Python,
}

impl Lang {
    fn path(self) -> &'static str {
        match self {
            Lang::C => "gen.c",
            Lang::Python => "gen.py",
        }
    }
}

/// The text of entity `name`. `shape` picks the kind, `body` the content and
/// `sig` the signature, so that an edit can change one and not the other.
fn part_text(lang: Lang, name: &str, shape: u8, sig: u8, body: &[u8]) -> String {
    let stmts = |indent: &str, end: &str| -> String {
        body.iter()
            .enumerate()
            .map(|(i, v)| format!("{indent}x{i} = {v}{end}\n"))
            .collect()
    };
    match (lang, shape % 5) {
        (Lang::Python, 0) => format!("{name} = {}\n", body.first().copied().unwrap_or(0)),
        (Lang::Python, 1) => format!(
            "# About {name}.\ndef {name}(a{sig}):\n{}    return a{sig}\n",
            stmts("    ", "")
        ),
        (Lang::Python, _) => format!(
            "def {name}(a{sig}):\n{}    return a{sig}\n",
            stmts("    ", "")
        ),
        (Lang::C, 0) => format!("#define {name}(a{sig}) ((a{sig}) + {})\n", body.len()),
        (Lang::C, 1) => format!(
            "struct {name} {{\n{}\tint tail{sig};\n}};\n",
            body.iter()
                .enumerate()
                .map(|(i, v)| format!("\tint f{i}_{v};\n"))
                .collect::<String>()
        ),
        (Lang::C, 2) => format!(
            "static int {name} = {};\n",
            body.first().copied().unwrap_or(0)
        ),
        (Lang::C, 3) => format!(
            "/* About {name}. */\nstatic int {name}(int a{sig})\n{{\n\tint x0;\n{}\treturn a{sig};\n}}\n",
            stmts("\t", ";")
        ),
        (Lang::C, _) => format!(
            "int {name}(int a{sig})\n{{\n\tint x0;\n{}\treturn a{sig};\n}}\n",
            stmts("\t", ";")
        ),
    }
}

fn render(lang: Lang, parts: &[Part]) -> String {
    let mut out = match lang {
        Lang::C => "#include <stdio.h>\n\n".to_string(),
        Lang::Python => "import os\n\n".to_string(),
    };
    for part in parts {
        out.push_str(&part.text);
        out.push_str(&"\n".repeat(part.gap));
    }
    out
}

/// A change to a list of parts. Indexes are taken modulo the length.
#[derive(Clone, Debug)]
enum Edit {
    Body {
        at: usize,
        body: Vec<u8>,
    },
    Sig {
        at: usize,
        sig: u8,
    },
    Add {
        at: usize,
        shape: u8,
        body: Vec<u8>,
        gap: usize,
    },
    Delete {
        at: usize,
    },
    Move {
        from: usize,
        to: usize,
    },
}

fn edit() -> impl Strategy<Value = Edit> {
    let body = || prop::collection::vec(0u8..4, 0..4);
    prop_oneof![
        4 => (any::<usize>(), body()).prop_map(|(at, body)| Edit::Body { at, body }),
        2 => (any::<usize>(), 1u8..4).prop_map(|(at, sig)| Edit::Sig { at, sig }),
        4 => (any::<usize>(), any::<u8>(), body(), 0usize..3)
            .prop_map(|(at, shape, body, gap)| Edit::Add { at, shape, body, gap }),
        2 => any::<usize>().prop_map(|at| Edit::Delete { at }),
        1 => (any::<usize>(), any::<usize>()).prop_map(|(from, to)| Edit::Move { from, to }),
    ]
}

/// The shape and signature a part was generated with, kept so that an edit
/// can regenerate it.
#[derive(Clone, Debug)]
struct Spec {
    shape: u8,
    sig: u8,
    body: Vec<u8>,
}

#[derive(Clone, Debug)]
struct File {
    lang: Lang,
    parts: Vec<(Part, Spec)>,
}

impl File {
    fn text(&self) -> String {
        let parts: Vec<Part> = self.parts.iter().map(|(p, _)| p.clone()).collect();
        render(self.lang, &parts)
    }

    /// Apply edits. `side` makes the names of added entities unique to one
    /// side, and `own` says which of the original entities this side may
    /// touch (all of them when `None`).
    fn apply(&self, edits: &[Edit], side: &str, own: Option<u8>) -> File {
        let mut file = self.clone();
        let allowed = |name: &str| match own {
            None => true,
            Some(parity) => {
                // Original entities are named e<N>. Added ones belong to
                // the side that added them.
                name.strip_prefix('e')
                    .and_then(|n| n.parse::<u8>().ok())
                    .is_none_or(|n| n % 2 == parity)
            }
        };
        for (n, edit) in edits.iter().enumerate() {
            let len = file.parts.len();
            match edit {
                Edit::Body { at, body } if len > 0 => {
                    let (part, spec) = &mut file.parts[at % len];
                    if allowed(&part.name) {
                        spec.body = body.clone();
                        part.text = part_text(file.lang, &part.name, spec.shape, spec.sig, body);
                    }
                }
                Edit::Sig { at, sig } if len > 0 => {
                    let (part, spec) = &mut file.parts[at % len];
                    if allowed(&part.name) {
                        spec.sig = *sig;
                        part.text = part_text(file.lang, &part.name, spec.shape, *sig, &spec.body);
                    }
                }
                Edit::Add {
                    at,
                    shape,
                    body,
                    gap,
                } => {
                    let name = format!("{side}{n}");
                    let spec = Spec {
                        shape: *shape,
                        sig: 0,
                        body: body.clone(),
                    };
                    let text = part_text(file.lang, &name, *shape, 0, body);
                    // Python needs a blank line or nothing; both parse.
                    let part = Part {
                        name,
                        text,
                        gap: *gap,
                    };
                    file.parts.insert(at % (len + 1), (part, spec));
                }
                Edit::Delete { at } if len > 0 => {
                    if allowed(&file.parts[at % len].0.name) {
                        file.parts.remove(at % len);
                    }
                }
                Edit::Move { from, to } if len > 1 && own.is_none() => {
                    let part = file.parts.remove(from % len);
                    file.parts.insert(to % len, part);
                }
                _ => {}
            }
        }
        file
    }
}

fn file() -> impl Strategy<Value = File> {
    let part = (any::<u8>(), prop::collection::vec(0u8..4, 0..4), 0usize..3);
    (
        prop_oneof![3 => Just(Lang::C), 1 => Just(Lang::Python)],
        prop::collection::vec(part, 0..8),
    )
        .prop_map(|(lang, parts)| File {
            lang,
            parts: parts
                .into_iter()
                .enumerate()
                .map(|(n, (shape, body, gap))| {
                    let name = format!("e{n}");
                    let text = part_text(lang, &name, shape, 0, &body);
                    (
                        Part { name, text, gap },
                        Spec {
                            shape,
                            sig: 0,
                            body,
                        },
                    )
                })
                .collect(),
        })
}

fn edits() -> impl Strategy<Value = Vec<Edit>> {
    prop::collection::vec(edit(), 0..5)
}

fn merge(
    path: &str,
    base: &str,
    ours: &str,
    theirs: &str,
    options: &MergeOptions,
) -> (bool, String) {
    let outcome = merge_files(
        path,
        base.as_bytes(),
        ours.as_bytes(),
        theirs.as_bytes(),
        options,
    );
    assert_eq!(outcome.clean, outcome.conflicts.is_empty());
    assert_eq!(outcome.stats.conflicted, outcome.conflicts.len());
    (
        outcome.clean,
        String::from_utf8(outcome.merged).expect("generated text is UTF-8"),
    )
}

fn strict() -> MergeOptions {
    MergeOptions {
        line_rescue: false,
        ..MergeOptions::default()
    }
}

/// Entity id to (sig_hash, body_hash), without the file entity.
fn hashes(path: &str, text: &str) -> BTreeMap<String, (String, String)> {
    index_file(path, text.as_bytes())
        .entities
        .into_iter()
        .skip(1)
        .map(|e| (e.id, (e.sig_hash, e.body_hash)))
        .collect()
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(600))]

    /// merge(b, a, b) = a, merge(b, b, t) = t and merge(b, x, x) = x, with
    /// and without the line rescue, for arbitrary edits including moves.
    #[test]
    fn identities(base in file(), a in edits(), b in edits()) {
        let path = base.lang.path();
        let (x, y) = (base.apply(&a, "o", None).text(), base.apply(&b, "t", None).text());
        let base = base.text();
        for options in [MergeOptions::default(), strict()] {
            prop_assert_eq!(merge(path, &base, &x, &base, &options), (true, x.clone()));
            prop_assert_eq!(merge(path, &base, &base, &x, &options), (true, x.clone()));
            prop_assert_eq!(merge(path, &base, &x, &x, &options), (true, x.clone()));
            prop_assert_eq!(merge(path, &x, &x, &y, &options), (true, y.clone()));
        }
    }

    /// The same inputs give the same bytes, the same conflicts and the same
    /// counters, whatever the inputs are.
    #[test]
    fn deterministic(base in file(), a in edits(), b in edits()) {
        let path = base.lang.path();
        let (ours, theirs) = (base.apply(&a, "o", None).text(), base.apply(&b, "t", None).text());
        let base = base.text();
        let run = || merge_files(path, base.as_bytes(), ours.as_bytes(), theirs.as_bytes(), &MergeOptions::default());
        let (first, second) = (run(), run());
        prop_assert_eq!(&first, &second);
        // A clean result holds every entity once: no id is numbered.
        if first.clean {
            let merged = String::from_utf8(first.merged).unwrap();
            prop_assert!(hashes(path, &merged).keys().all(|id| !id.contains('~')), "{}", merged);
        }
    }

    /// When the two footprints against the base are disjoint and touch only
    /// named entities, the entity merge is clean, without help from the
    /// line merge, and every changed entity is as its side left it.
    #[test]
    fn disjoint_footprints_merge_cleanly(base in file(), a in edits(), b in edits()) {
        let path = base.lang.path();
        let (ours, theirs) = (base.apply(&a, "o", Some(0)).text(), base.apply(&b, "t", Some(1)).text());
        let base = base.text();
        let footprint = |side: &str| footprint_of_files(path, Some(base.as_bytes()), Some(side.as_bytes()));
        let (fo, ft) = (footprint(&ours), footprint(&theirs));
        let ids = |fp: &[dibs_core::FootprintEntry]| -> BTreeSet<String> { fp.iter().map(|e| e.id.clone()).collect() };
        let named = |fp: &[dibs_core::FootprintEntry]| fp.iter().all(|e| !e.id.ends_with("#file:*"));
        prop_assume!(named(&fo) && named(&ft) && ids(&fo).is_disjoint(&ids(&ft)));

        let outcome = merge_files(path, base.as_bytes(), ours.as_bytes(), theirs.as_bytes(), &strict());
        let merged = String::from_utf8(outcome.merged.clone()).unwrap();
        prop_assert!(outcome.clean, "conflicts {:?}\n--- base\n{}--- ours\n{}--- theirs\n{}--- merged\n{}",
            outcome.conflicts, base, ours, theirs, merged);
        prop_assert!(!outcome.stats.fallback_whole_file);

        let result = hashes(path, &merged);
        for (side, fp) in [(&ours, &fo), (&theirs, &ft)] {
            let wanted = hashes(path, side);
            for entry in fp {
                match entry.change {
                    Change::Del => prop_assert!(!result.contains_key(&entry.id), "{} is back\n{}", entry.id, merged),
                    _ => prop_assert_eq!(result.get(&entry.id), wanted.get(&entry.id), "{}\n{}", &entry.id, merged),
                }
            }
        }
        // Entities nobody touched are as they were.
        let touched: BTreeSet<String> = ids(&fo).union(&ids(&ft)).cloned().collect();
        for (id, before) in hashes(path, &base) {
            if !touched.contains(&id) {
                prop_assert_eq!(result.get(&id), Some(&before), "{}\n{}", id, merged);
            }
        }
        // And the footprint of the merge is the union of the two.
        let merged_fp = ids(&footprint(&merged));
        prop_assert_eq!(merged_fp, touched);
    }

    /// Whatever the two sides did, a conflict is always reported with a
    /// reason from the fixed list and a marker in the text, and a clean
    /// result never contains a marker.
    #[test]
    fn conflicts_are_always_visible(base in file(), a in edits(), b in edits()) {
        let path = base.lang.path();
        let (ours, theirs) = (base.apply(&a, "o", None).text(), base.apply(&b, "t", None).text());
        let base = base.text();
        for options in [MergeOptions::default(), strict()] {
            let outcome = merge_files(path, base.as_bytes(), ours.as_bytes(), theirs.as_bytes(), &options);
            let merged = String::from_utf8(outcome.merged).unwrap();
            prop_assert_eq!(outcome.clean, !merged.contains("<<<<<<< ours\n"), "{}", merged);
            let reasons = [
                reason::SAME_LINES, reason::DELETED_AND_CHANGED, reason::ADDED_TWICE,
                reason::SAME_PLACE, reason::MOVED_TWICE, reason::DOES_NOT_PARSE, reason::WRONG_ENTITIES,
            ];
            for conflict in &outcome.conflicts {
                prop_assert!(reasons.contains(&conflict.reason.as_str()));
                prop_assert!(conflict.entity.starts_with(path));
            }
        }
    }
}

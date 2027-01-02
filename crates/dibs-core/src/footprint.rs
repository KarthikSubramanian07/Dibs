//! Footprints: the set of entities a change touches (PROTOCOL.md section 3).

use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};

use crate::entity::{Entity, file_entity_id};
use crate::git::{ChangedPath, GitError, Repo, SUBMODULE};
use crate::index::scan;

/// How a change touches one entity.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Change {
    /// The entity text changed and its signature did not.
    Body,
    /// The signature changed.
    Sig,
    /// The entity exists only after the change.
    Add,
    /// The entity exists only before the change.
    Del,
}

/// One entry of a footprint.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub struct FootprintEntry {
    /// The entity id.
    pub id: String,
    /// What happened to it.
    pub change: Change,
}

/// The footprint of changing one file from `old` to `new`. `None` means the
/// file does not exist on that side.
///
/// A change is reported on the innermost entity that contains it. Text
/// outside every named entity (includes, file comments, the header of a
/// class) is reported on the file entity or on the container. Blank lines
/// between entities are not a change to anything: adding a function also
/// adds the blank line that separates it, and that must not require dibs on
/// the whole file.
///
/// The order of the members belongs to the file or the container they are
/// in. Moving an entity past another one, or to the other side of text that
/// stands between entities (an `#endif`, say), is reported as a `body`
/// change of that file or container. Without this, two changes with
/// disjoint footprints could both move the same function.
///
/// The order is: the file entity if it changed, then entities in the order
/// of the new file, then deleted entities in the order of the old file.
pub fn footprint_of_files(
    path: &str,
    old: Option<&[u8]>,
    new: Option<&[u8]>,
) -> Vec<FootprintEntry> {
    let file_id = file_entity_id(path);
    let entry = |id: &str, change| FootprintEntry {
        id: id.to_string(),
        change,
    };
    let (old_src, new_src) = (old, new);
    let (old, new) = match (old, new) {
        (None, None) => return Vec::new(),
        (Some(old), Some(new)) if old == new => return Vec::new(),
        (old, new) => (
            old.map(|src| scan(path, src, false)),
            new.map(|src| scan(path, src, false)),
        ),
    };
    let entities = |index: &Option<crate::index::FileIndex>| -> Vec<Entity> {
        index
            .as_ref()
            .map_or_else(Vec::new, |i| i.entities[1..].to_vec())
    };
    let (old_entities, new_entities) = (entities(&old), entities(&new));

    let before: HashMap<&str, &Entity> = old_entities.iter().map(|e| (e.id.as_str(), e)).collect();
    let after: HashMap<&str, &Entity> = new_entities.iter().map(|e| (e.id.as_str(), e)).collect();

    // Files and containers whose common members are not where they were.
    let mut rearranged: HashSet<&str> = HashSet::new();
    let mut out = Vec::new();
    match (&old, &new, old_src, new_src) {
        (None, Some(_), ..) => out.push(entry(&file_id, Change::Add)),
        (Some(_), None, ..) => out.push(entry(&file_id, Change::Del)),
        (Some(old), Some(new), Some(old_src), Some(new_src)) => {
            let common = |id: &str| before.contains_key(id) && after.contains_key(id);
            let (was, is) = (old.layout(old_src, common), new.layout(new_src, common));
            rearranged = is
                .iter()
                .filter(|&(owner, members)| was.get(owner).is_some_and(|w| w != members))
                .map(|(owner, _)| new.entity(owner).map_or(file_id.as_str(), |e| &e.id))
                .collect();
            if old.file_entity().body_hash != new.file_entity().body_hash
                || rearranged.contains(file_id.as_str())
            {
                out.push(entry(&file_id, Change::Body));
            }
        }
        _ => unreachable!("an index exists exactly where a source does"),
    }

    for e in &new_entities {
        match before.get(e.id.as_str()) {
            None => out.push(entry(&e.id, Change::Add)),
            Some(b) if b.sig_hash != e.sig_hash => out.push(entry(&e.id, Change::Sig)),
            Some(b) if b.body_hash != e.body_hash || rearranged.contains(e.id.as_str()) => {
                out.push(entry(&e.id, Change::Body))
            }
            Some(_) => {}
        }
    }
    for e in &old_entities {
        if !after.contains_key(e.id.as_str()) {
            out.push(entry(&e.id, Change::Del));
        }
    }
    out
}

/// The footprint between two trees of a repository.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct TreeFootprint {
    /// The base revision, resolved to an object id.
    pub base: String,
    /// The head revision, resolved. `None` means the working tree.
    pub head: Option<String>,
    /// Every path that differs, with Git's status letter.
    pub files: Vec<FileStatus>,
    /// The footprint, file by file in path order.
    pub entities: Vec<FootprintEntry>,
}

/// One changed path of a [`TreeFootprint`].
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct FileStatus {
    /// Repository-relative path.
    pub path: String,
    /// `A`, `M`, `D` or `T`, as Git reports it.
    pub status: char,
}

/// What a change does to a path besides its text: a new file mode, or a
/// submodule that appears, goes or moves to another commit.
fn whole_file_change(changed: &ChangedPath) -> Option<Change> {
    match (changed.old_mode, changed.new_mode) {
        (0, SUBMODULE) => Some(Change::Add),
        (SUBMODULE, 0) => Some(Change::Del),
        (SUBMODULE, _) | (_, SUBMODULE) => Some(Change::Body),
        (0, _) | (_, 0) => None,
        (old, new) => (old != new).then_some(Change::Body),
    }
}

/// The footprint of the change from `base` to `head`, or from `base` to the
/// working tree when `head` is `None`. A new file mode and a submodule that
/// moves to another commit are changes to the file entity.
pub fn footprint_between(
    repo: &Repo,
    base: &str,
    head: Option<&str>,
) -> Result<TreeFootprint, GitError> {
    let base_id = repo.resolve(base)?;
    let head_id = head.map(|h| repo.resolve(h)).transpose()?;
    let changed = repo.changed_paths(&base_id, head_id.as_deref())?;
    let mut blobs = repo.blobs()?;
    let mut entities = Vec::new();
    for change in &changed {
        let path = &change.path;
        let old = match change.old_mode {
            SUBMODULE => None,
            _ => blobs.read(&base_id, path)?,
        };
        let new = match &head_id {
            _ if change.new_mode == SUBMODULE => None,
            Some(head) => blobs.read(head, path)?,
            None => repo.read_worktree(path)?,
        };
        let mut entries = footprint_of_files(path, old.as_deref(), new.as_deref());
        let id = file_entity_id(path);
        if let Some(change) = whole_file_change(change)
            && entries.iter().all(|e| e.id != id)
        {
            entries.insert(0, FootprintEntry { id, change });
        }
        entities.extend(entries);
    }
    Ok(TreeFootprint {
        base: base_id,
        head: head_id,
        files: changed
            .into_iter()
            .map(|c| FileStatus {
                path: c.path,
                status: c.status,
            })
            .collect(),
        entities,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fp(path: &str, old: Option<&str>, new: Option<&str>) -> Vec<(String, Change)> {
        footprint_of_files(path, old.map(str::as_bytes), new.map(str::as_bytes))
            .into_iter()
            .map(|e| (e.id.split_once('#').unwrap().1.to_string(), e.change))
            .collect()
    }

    fn pairs(expected: &[(&str, Change)]) -> Vec<(String, Change)> {
        expected
            .iter()
            .map(|(id, c)| (id.to_string(), *c))
            .collect()
    }

    const BASE: &str = "\
#include <stdio.h>

static int f(int a)
{
\treturn a;
}

int g(void)
{
\treturn f(1);
}
";

    #[test]
    fn identical_files_have_an_empty_footprint() {
        assert!(fp("a.c", Some(BASE), Some(BASE)).is_empty());
        assert!(fp("a.c", None, None).is_empty());
    }

    #[test]
    fn body_and_signature_changes_are_told_apart() {
        let body = BASE.replace("return a;", "return a + 1;");
        assert_eq!(
            fp("a.c", Some(BASE), Some(&body)),
            pairs(&[("fn:f", Change::Body)])
        );
        let sig = BASE.replace("f(int a)", "f(long a)");
        assert_eq!(
            fp("a.c", Some(BASE), Some(&sig)),
            pairs(&[("fn:f", Change::Sig)])
        );
    }

    #[test]
    fn added_and_deleted_entities() {
        let added = format!("{BASE}\nint h(void)\n{{\n\treturn 2;\n}}\n");
        assert_eq!(
            fp("a.c", Some(BASE), Some(&added)),
            pairs(&[("fn:h", Change::Add)])
        );
        assert_eq!(
            fp("a.c", Some(&added), Some(BASE)),
            pairs(&[("fn:h", Change::Del)])
        );
    }

    #[test]
    fn a_rename_is_a_delete_and_an_add() {
        let renamed = BASE.replace("int g(void)", "int g2(void)");
        assert_eq!(
            fp("a.c", Some(BASE), Some(&renamed)),
            pairs(&[("fn:g2", Change::Add), ("fn:g", Change::Del)])
        );
    }

    #[test]
    fn text_outside_entities_is_reported_on_the_file() {
        let include = BASE.replace(
            "#include <stdio.h>",
            "#include <stdio.h>\n#include <stdlib.h>",
        );
        assert_eq!(
            fp("a.c", Some(BASE), Some(&include)),
            pairs(&[("file:*", Change::Body)])
        );
    }

    #[test]
    fn blank_lines_touch_nothing() {
        let spaced = BASE.replace("}\n\nint g", "}\n\n\n\nint g");
        assert!(fp("a.c", Some(BASE), Some(&spaced)).is_empty());
    }

    #[test]
    fn moving_an_entity_is_a_change_to_the_file() {
        let reordered = "\
#include <stdio.h>

int g(void)
{
\treturn f(1);
}

static int f(int a)
{
\treturn a;
}
";
        assert_eq!(
            fp("a.c", Some(BASE), Some(reordered)),
            pairs(&[("file:*", Change::Body)])
        );

        // Past a line that is not part of any entity counts too.
        let base = "#ifdef A\nint a(void) { return 1; }\n#endif\nint b(void) { return 2; }\n";
        let moved = "#ifdef A\nint a(void) { return 1; }\nint b(void) { return 2; }\n#endif\n";
        assert_eq!(
            fp("a.c", Some(base), Some(moved)),
            pairs(&[("file:*", Change::Body)])
        );

        // Adding or deleting next to it does not.
        let grown = base.replace("#endif\n", "int c(void) { return 3; }\n#endif\nint d;\n");
        assert_eq!(
            fp("a.c", Some(base), Some(&grown)),
            pairs(&[("fn:c", Change::Add), ("var:d", Change::Add)])
        );
        assert_eq!(
            fp("a.c", Some(&grown), Some(base)),
            pairs(&[("fn:c", Change::Del), ("var:d", Change::Del)])
        );
    }

    #[test]
    fn moving_a_method_is_a_change_to_its_class() {
        let base = "import os\n\nclass A:\n    def f(self):\n        return 1\n\n    def g(self):\n        return 2\n\ndef top():\n    return 0\n";
        let moved = "import os\n\nclass A:\n    def g(self):\n        return 2\n\n    def f(self):\n        return 1\n\ndef top():\n    return 0\n";
        assert_eq!(
            fp("a.py", Some(base), Some(moved)),
            pairs(&[("class:A", Change::Body)])
        );
        let class_moved = "import os\n\ndef top():\n    return 0\n\nclass A:\n    def f(self):\n        return 1\n\n    def g(self):\n        return 2\n";
        assert_eq!(
            fp("a.py", Some(base), Some(class_moved)),
            pairs(&[("file:*", Change::Body)])
        );
    }

    #[test]
    fn a_comment_directly_above_an_entity_is_part_of_it() {
        let commented = BASE.replace("static int f", "/* Returns a. */\nstatic int f");
        assert_eq!(
            fp("a.c", Some(BASE), Some(&commented)),
            pairs(&[("fn:f", Change::Body)])
        );
    }

    #[test]
    fn new_and_deleted_files() {
        assert_eq!(
            fp("a.c", None, Some(BASE)),
            pairs(&[
                ("file:*", Change::Add),
                ("fn:f", Change::Add),
                ("fn:g", Change::Add)
            ])
        );
        assert_eq!(
            fp("a.c", Some(BASE), None),
            pairs(&[
                ("file:*", Change::Del),
                ("fn:f", Change::Del),
                ("fn:g", Change::Del)
            ])
        );
    }

    #[test]
    fn files_without_a_grammar_are_one_entry() {
        assert_eq!(
            fp("notes.txt", Some("a\n"), Some("b\n")),
            pairs(&[("file:*", Change::Body)])
        );
        assert_eq!(
            fp("notes.txt", None, Some("b\n")),
            pairs(&[("file:*", Change::Add)])
        );
        assert_eq!(
            fp("notes.txt", Some("a\n"), None),
            pairs(&[("file:*", Change::Del)])
        );
        // Without a grammar there is no notion of a blank line that does
        // not matter.
        assert_eq!(
            fp("notes.txt", Some("a\n"), Some("a\n\n")),
            pairs(&[("file:*", Change::Body)])
        );
    }

    #[test]
    fn a_method_change_is_reported_on_the_method_only() {
        let base = "class A:\n    x = 1\n\n    def f(self):\n        return 1\n\n    def g(self):\n        return 2\n";
        let method = base.replace("return 2", "return 3");
        assert_eq!(
            fp("a.py", Some(base), Some(&method)),
            pairs(&[("method:A.g", Change::Body)])
        );
        let header = base.replace("class A:", "class A(Base):");
        assert_eq!(
            fp("a.py", Some(base), Some(&header)),
            pairs(&[("class:A", Change::Sig)])
        );
        let added = format!("{base}\n    def h(self):\n        return 4\n");
        assert_eq!(
            fp("a.py", Some(base), Some(&added)),
            pairs(&[("method:A.h", Change::Add)])
        );
    }

    #[test]
    fn entries_serialize_as_the_protocol_says() {
        let entry = FootprintEntry {
            id: "a.c#fn:f".to_string(),
            change: Change::Body,
        };
        assert_eq!(
            serde_json::to_string(&entry).unwrap(),
            r#"{"id":"a.c#fn:f","change":"body"}"#
        );
        for (change, word) in [
            (Change::Sig, "sig"),
            (Change::Add, "add"),
            (Change::Del, "del"),
        ] {
            assert_eq!(
                serde_json::to_string(&change).unwrap(),
                format!("\"{word}\"")
            );
        }
    }
}

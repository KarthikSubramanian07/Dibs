//! The entity index: split a source file into named entities and the gaps
//! between them (PROTOCOL.md section 2).
//!
//! Two views of a file come out of one parse:
//!
//! * `entities`: the records the protocol describes, the file entity first
//!   and then every named entity in source order.
//! * `chunks`: a tiling of the file. Every byte belongs to exactly one chunk,
//!   either an entity chunk or a gap. Concatenating the chunks gives the file
//!   back byte for byte. The merge and the footprint work on this tiling.
//!
//! Containers (a class, an `impl` block) are entities, but their members are
//! entities too, so a container never owns a chunk. Its header and the text
//! between its members stay in the gaps. That keeps one representation for a
//! class whether it has members or not.

use std::collections::{HashMap, HashSet};

use serde::Serialize;
use tree_sitter::{Node, Parser};

use crate::entity::{Entity, EntityKind, entity_id, file_entity_id};
use crate::hash;
use crate::lang::Language;

mod c;
mod go;
mod javascript;
mod python;
mod rust;

/// What a grammar module says about one syntax node.
pub(crate) enum Visit<'t> {
    /// The node is an entity.
    Entity(Found<'t>),
    /// The node is not an entity, but its children may be (a preprocessor
    /// conditional, an export statement).
    Descend,
    /// Nothing to index here. The text stays in a gap.
    Skip,
}

/// An entity found by a grammar module.
pub(crate) struct Found<'t> {
    pub kind: EntityKind,
    /// The name, already qualified by the container if there is one.
    pub name: String,
    /// Where the signature ends. `None` means the whole text is the
    /// signature, so any change to the entity is a signature change.
    pub sig_end: Option<usize>,
    /// Where the entity ends. Usually the end of the node. C needs the
    /// semicolon after `struct x { ... }`, which is a sibling token.
    pub end: usize,
    /// For a container, the node whose children are the members.
    pub members: Option<Node<'t>>,
}

/// The language-specific half of the indexer.
pub(crate) struct Spec {
    /// Classify one node. The second argument is the source, the third the
    /// name of the enclosing container.
    pub classify: for<'t> fn(Node<'t>, &[u8], Option<&str>) -> Visit<'t>,
    /// Node kinds that attach to the entity below them: comments, and in
    /// Rust also attributes.
    pub leading: fn(&str) -> bool,
    /// Node kinds that are comments, for a comment trailing on the last line
    /// of an entity.
    pub comment: fn(&str) -> bool,
    /// Node kinds that are uses of a name.
    pub reference: fn(&str) -> bool,
    /// Node kinds that hold unparsed text in which names are found by a word
    /// scan (the body of a C macro).
    pub raw_text: fn(&str) -> bool,
    /// Whether indentation decides which block a line belongs to (Python).
    pub indent_scoped: bool,
}

fn spec(language: Language) -> &'static Spec {
    match language {
        Language::C => &c::SPEC,
        Language::Python => &python::SPEC,
        Language::Rust => &rust::SPEC,
        Language::Go => &go::SPEC,
        Language::JavaScript | Language::TypeScript | Language::Tsx => &javascript::SPEC,
    }
}

/// One piece of the tiling of a file.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Chunk {
    /// First byte.
    pub start: usize,
    /// One past the last byte.
    pub end: usize,
    /// Index into [`FileIndex::entities`] for an entity chunk, `None` for a gap.
    pub entity: Option<usize>,
}

/// How well a file parsed.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
pub struct ParseReport {
    /// Error and missing nodes anywhere in the tree.
    pub error_nodes: usize,
    /// Error nodes outside every entity, where the file structure is read.
    /// The entity merge does not trust a file that has any of these.
    pub structural_errors: usize,
}

/// The index of one file.
#[derive(Clone, Debug)]
pub struct FileIndex {
    /// Repository-relative path, as given by the caller.
    pub path: String,
    /// The language, or `None` when there is no grammar for the file.
    pub language: Option<Language>,
    /// The file entity first, then the named entities in source order.
    pub entities: Vec<Entity>,
    /// The tiling: entity chunks and gaps, in order, covering every byte.
    pub chunks: Vec<Chunk>,
    /// Parse quality. All zero when there is no grammar.
    pub parse: ParseReport,
    /// Per entity, parallel to `entities`.
    pub(crate) meta: Vec<Meta>,
}

/// Facts about an entity that the merge needs and the protocol record does
/// not carry.
#[derive(Clone, Debug, Default)]
pub(crate) struct Meta {
    /// Members of this entity are entities themselves.
    pub container: bool,
    /// Index of the container this entity is a member of. 0 is the file.
    pub parent: usize,
    /// Entities with the same scope can be reordered among themselves
    /// without changing what block they belong to.
    pub scope: String,
    /// In a language where indentation ends a block, the column the entity
    /// starts in. 0 elsewhere. Where a block ends, an entity of the block
    /// (deeper) must come before one that follows the block.
    pub depth: usize,
    /// Names used inside the entity, sorted, before filtering against the
    /// index run.
    pub candidates: Vec<String>,
}

impl FileIndex {
    /// The innermost entity that contains `line` (1-based). A line outside
    /// every named entity belongs to the file entity.
    pub fn locate(&self, line: u32) -> &Entity {
        self.entities[1..]
            .iter()
            .rev()
            .find(|e| e.start_line <= line && line <= e.end_line)
            .unwrap_or(&self.entities[0])
    }

    /// The whole-file entity.
    pub fn file_entity(&self) -> &Entity {
        &self.entities[0]
    }

    /// Look an entity up by id.
    pub fn entity(&self, id: &str) -> Option<&Entity> {
        self.entities.iter().find(|e| e.id == id)
    }

    /// The order of things inside the file and inside every container. For
    /// each of them, by id: its members that `keep` accepts, in source
    /// order, with `None` wherever text of its own stands between them.
    ///
    /// Two versions of a file with the same layout have their common
    /// entities in the same order, on the same side of every preprocessor
    /// line, in the same class. The footprint uses this to see moves.
    pub(crate) fn layout(
        &self,
        src: &[u8],
        keep: impl Fn(&str) -> bool,
    ) -> HashMap<&str, Vec<Option<&str>>> {
        // (offset, entity index or None for a line of own text, owner)
        let mut events: Vec<(usize, Option<usize>, usize)> = (1..self.entities.len())
            .filter(|&i| keep(&self.entities[i].id))
            .map(|i| (self.entities[i].start_byte, Some(i), self.meta[i].parent))
            .collect();
        let containers: Vec<usize> = (1..self.entities.len())
            .filter(|&i| self.meta[i].container)
            .collect();
        for gap in self.chunks.iter().filter(|c| c.entity.is_none()) {
            let mut offset = gap.start;
            for line in lines(&src[gap.start..gap.end]) {
                if !is_blank(line) {
                    let owner = containers.iter().rev().find(|&&c| {
                        self.entities[c].start_byte <= offset && offset < self.entities[c].end_byte
                    });
                    events.push((offset, None, owner.copied().unwrap_or(0)));
                }
                offset += line.len();
            }
        }
        // A container starts where its first line of own text starts. The
        // container comes first: it is a member of its parent.
        events.sort_by_key(|&(offset, entity, _)| (offset, entity.is_none()));

        let mut layout: HashMap<&str, Vec<Option<&str>>> = HashMap::new();
        for (_, entity, owner) in events {
            let members = layout.entry(self.entities[owner].id.as_str()).or_default();
            let item = entity.map(|i| self.entities[i].id.as_str());
            if item.is_some() || members.last() != Some(&None) {
                members.push(item);
            }
        }
        layout
    }
}

/// Index one file. `refs` are left empty until [`resolve_refs`] has seen
/// every file of the run.
pub fn index_file(path: &str, src: &[u8]) -> FileIndex {
    scan(path, src, true)
}

/// Index one file. With `want_refs` off, the walk for used names is skipped,
/// which is what the merge and the footprint want.
pub(crate) fn scan(path: &str, src: &[u8], want_refs: bool) -> FileIndex {
    let language = Language::from_path(path);
    let mut walker = Walker {
        src,
        spec: None,
        raws: Vec::new(),
        leaf_end: 0,
        structural_errors: 0,
        want_refs,
    };
    let mut error_nodes = 0;
    if let Some(language) = language {
        let mut parser = Parser::new();
        parser
            .set_language(&language.grammar())
            .expect("the bundled grammars match the tree-sitter runtime");
        if let Some(tree) = parser.parse(src, None) {
            walker.spec = Some(spec(language));
            let root = tree.root_node();
            if root.is_error() {
                walker.structural_errors += 1;
            }
            walker.scan_children(root, None);
            error_nodes = count_errors(root);
        }
    }
    build(
        path,
        src,
        language,
        walker.raws,
        ParseReport {
            error_nodes,
            structural_errors: walker.structural_errors,
        },
    )
}

/// An entity as the walker saw it, before ids and hashes.
struct Raw {
    kind: EntityKind,
    name: String,
    /// Start of the entity node itself, without the comment above it.
    node_start: usize,
    /// End of the entity proper, without the rest of its last line.
    node_end: usize,
    /// Span including the leading comment and the rest of the last line.
    start: usize,
    end: usize,
    sig_end: Option<usize>,
    parent: Option<usize>,
    container: bool,
    column: usize,
    candidates: Vec<String>,
}

struct Walker<'a> {
    src: &'a [u8],
    spec: Option<&'static Spec>,
    raws: Vec<Raw>,
    /// End of the last leaf entity, so that chunks never overlap.
    leaf_end: usize,
    structural_errors: usize,
    want_refs: bool,
}

impl<'a> Walker<'a> {
    fn scan_children(&mut self, parent: Node<'_>, container: Option<usize>) {
        let Some(spec) = self.spec else { return };
        let mut cursor = parent.walk();
        let children: Vec<Node<'_>> = parent.children(&mut cursor).collect();
        for (i, child) in children.iter().enumerate() {
            if child.is_error() {
                self.structural_errors += 1;
                continue;
            }
            let container_name = container.map(|c| self.raws[c].name.clone());
            match (spec.classify)(*child, self.src, container_name.as_deref()) {
                Visit::Skip => {}
                Visit::Descend => self.scan_children(*child, container),
                Visit::Entity(found) => {
                    let is_container = found.members.is_some();
                    let mut start = self.leading_start(spec, &children, i);
                    let end = self.trailing_end(spec, &children, i, found.end);
                    if !is_container {
                        start = start.max(self.leaf_end);
                        if end <= start {
                            continue;
                        }
                        self.leaf_end = end;
                    }
                    let mut candidates = Vec::new();
                    if self.want_refs {
                        collect_names(*child, self.src, spec, &mut candidates);
                        let own = found.name.rsplit('.').next().unwrap_or(&found.name);
                        candidates.retain(|c| c != own);
                        candidates.sort_unstable();
                        candidates.dedup();
                    }
                    self.raws.push(Raw {
                        kind: found.kind,
                        name: found.name,
                        node_start: child.start_byte(),
                        node_end: found.end,
                        start,
                        end,
                        sig_end: found.sig_end,
                        parent: container,
                        container: is_container,
                        column: child.start_position().column,
                        candidates,
                    });
                    if let Some(members) = found.members {
                        let index = self.raws.len() - 1;
                        self.scan_children(members, Some(index));
                    }
                }
            }
        }
    }

    /// Where the entity at `children[i]` starts once the comment block
    /// directly above it is attached. "Directly above" means no blank line
    /// in between and each comment starting on a line of its own.
    fn leading_start(&self, spec: &Spec, children: &[Node<'_>], i: usize) -> usize {
        let mut first = children[i];
        let mut j = i;
        while j > 0 {
            let prev = children[j - 1];
            if !(spec.leading)(prev.kind())
                || self.last_row(prev) + 1 != first.start_position().row
                || !self.blank_before(prev.start_byte())
            {
                break;
            }
            first = prev;
            j -= 1;
        }
        let start = first.start_byte();
        if self.blank_before(start) {
            self.line_start(start)
        } else {
            start
        }
    }

    /// Where the entity ends once the rest of its last line is included: a
    /// comment trailing on the same line, then the newline. If other code
    /// follows on the line, the entity ends where its node ends.
    fn trailing_end(&self, spec: &Spec, children: &[Node<'_>], i: usize, end: usize) -> usize {
        let src = self.src;
        if end > 0 && src[end - 1] == b'\n' {
            return end;
        }
        let mut p = self.skip_blanks(end);
        let next = children[i + 1..].iter().find(|n| n.start_byte() >= end);
        if let Some(next) = next
            && (spec.comment)(next.kind())
            && next.start_byte() == p
            && self.last_row(*next) == next.start_position().row
        {
            let comment_end = next.end_byte();
            if comment_end > 0 && src[comment_end - 1] == b'\n' {
                return comment_end;
            }
            p = self.skip_blanks(comment_end);
        }
        match src.get(p) {
            None => src.len(),
            Some(b'\n') => p + 1,
            Some(b'\r') if src.get(p + 1) == Some(&b'\n') => p + 2,
            Some(_) => end,
        }
    }

    /// The last row a node has text on. Some nodes (a `#define`, a Rust doc
    /// comment) include their newline and so report an end on the next row.
    fn last_row(&self, node: Node<'_>) -> usize {
        let end = node.end_byte();
        let row = node.end_position().row;
        if end > node.start_byte() && self.src[end - 1] == b'\n' {
            row.saturating_sub(1)
        } else {
            row
        }
    }

    fn line_start(&self, pos: usize) -> usize {
        self.src[..pos]
            .iter()
            .rposition(|&b| b == b'\n')
            .map_or(0, |p| p + 1)
    }

    /// Only spaces and tabs between the start of the line and `pos`.
    fn blank_before(&self, pos: usize) -> bool {
        self.src[self.line_start(pos)..pos]
            .iter()
            .all(|&b| b == b' ' || b == b'\t')
    }

    fn skip_blanks(&self, mut pos: usize) -> usize {
        while matches!(self.src.get(pos), Some(b' ' | b'\t')) {
            pos += 1;
        }
        pos
    }
}

/// Visit every node under `node`, the node itself included.
fn for_each_node<'t>(node: Node<'t>, mut visit: impl FnMut(Node<'t>) -> bool) {
    let mut cursor = node.walk();
    loop {
        // `visit` returns false to skip the subtree.
        if visit(cursor.node()) && cursor.goto_first_child() {
            continue;
        }
        loop {
            if cursor.goto_next_sibling() {
                break;
            }
            if !cursor.goto_parent() {
                return;
            }
        }
    }
}

fn count_errors(root: Node<'_>) -> usize {
    let mut count = 0;
    for_each_node(root, |node| {
        if node.is_error() || node.is_missing() {
            count += 1;
        }
        node.has_error()
    });
    count
}

fn collect_names(node: Node<'_>, src: &[u8], spec: &Spec, out: &mut Vec<String>) {
    for_each_node(node, |n| {
        let kind = n.kind();
        if (spec.reference)(kind) {
            out.push(String::from_utf8_lossy(&src[n.byte_range()]).into_owned());
        } else if (spec.raw_text)(kind) {
            words(&src[n.byte_range()], out);
        }
        true
    });
}

/// Identifier-shaped words in unparsed text.
fn words(text: &[u8], out: &mut Vec<String>) {
    let is_word = |b: u8| b.is_ascii_alphanumeric() || b == b'_';
    let mut i = 0;
    while i < text.len() {
        if is_word(text[i]) {
            let start = i;
            while i < text.len() && is_word(text[i]) {
                i += 1;
            }
            if !text[start].is_ascii_digit() {
                out.push(String::from_utf8_lossy(&text[start..i]).into_owned());
            }
        } else {
            i += 1;
        }
    }
}

/// Collapse every run of whitespace to one space and trim the ends, so that
/// reformatting a declaration does not change its signature hash.
pub(crate) fn normalize_whitespace(text: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(text.len());
    for word in text
        .split(|b| b.is_ascii_whitespace())
        .filter(|w| !w.is_empty())
    {
        if !out.is_empty() {
            out.push(b' ');
        }
        out.extend_from_slice(word);
    }
    out
}

/// Split `text` into lines, each with its terminator. The last line may have
/// none.
pub(crate) fn lines(text: &[u8]) -> impl Iterator<Item = &[u8]> {
    text.split_inclusive(|&b| b == b'\n')
}

pub(crate) fn is_blank(line: &[u8]) -> bool {
    line.iter().all(|b| b.is_ascii_whitespace())
}

fn build(
    path: &str,
    src: &[u8],
    language: Option<Language>,
    raws: Vec<Raw>,
    parse: ParseReport,
) -> FileIndex {
    let line_starts: Vec<usize> = std::iter::once(0)
        .chain(
            src.iter()
                .enumerate()
                .filter(|&(_, &b)| b == b'\n')
                .map(|(i, _)| i + 1),
        )
        .collect();
    let line_of = |byte: usize| line_starts.partition_point(|&s| s <= byte) as u32;

    // The tiling. Entity index is raw index + 1, the file entity being 0.
    let mut chunks = Vec::new();
    let mut pos = 0;
    for (i, raw) in raws.iter().enumerate().filter(|(_, r)| !r.container) {
        if raw.start > pos {
            chunks.push(Chunk {
                start: pos,
                end: raw.start,
                entity: None,
            });
        }
        chunks.push(Chunk {
            start: raw.start,
            end: raw.end,
            entity: Some(i + 1),
        });
        pos = raw.end;
    }
    if pos < src.len() {
        chunks.push(Chunk {
            start: pos,
            end: src.len(),
            entity: None,
        });
    }

    // Text that belongs to no leaf entity is owned by the innermost
    // container around it, or by the file. Blank lines are left out, so that
    // adding a member (and the blank line that separates it) does not count
    // as a change to the container.
    let containers: Vec<usize> = (0..raws.len()).filter(|&i| raws[i].container).collect();
    let mut own: HashMap<usize, blake3::Hasher> = HashMap::new();
    for gap in chunks.iter().filter(|c| c.entity.is_none()) {
        let mut offset = gap.start;
        for line in lines(&src[gap.start..gap.end]) {
            if !is_blank(line) {
                let owner = containers
                    .iter()
                    .rev()
                    .find(|&&c| raws[c].start <= offset && offset < raws[c].end)
                    .map_or(0, |&c| c + 1);
                let hasher = own.entry(owner).or_default();
                hasher.update(line.trim_ascii_end());
                hasher.update(b"\n");
            }
            offset += line.len();
        }
    }
    let own_hash = |index: usize| own.get(&index).map_or_else(|| hash::b3(b""), hash::finish);

    let file_hash = if language.is_some() {
        own_hash(0)
    } else {
        hash::b3(src)
    };
    let mut entities = Vec::with_capacity(raws.len() + 1);
    let mut meta = Vec::with_capacity(raws.len() + 1);
    entities.push(Entity {
        id: file_entity_id(path),
        path: path.to_string(),
        kind: EntityKind::File,
        name: "*".to_string(),
        start_line: 1,
        end_line: line_of(src.len().saturating_sub(1)).max(1),
        start_byte: 0,
        end_byte: src.len(),
        sig_hash: file_hash.clone(),
        body_hash: file_hash,
        refs: Vec::new(),
    });
    meta.push(Meta {
        container: true,
        ..Meta::default()
    });

    let mut seen: HashMap<String, u32> = HashMap::new();
    for (i, raw) in raws.iter().enumerate() {
        let mut id = entity_id(path, raw.kind, &raw.name);
        let count = seen.entry(id.clone()).or_insert(0);
        *count += 1;
        if *count > 1 {
            id = format!("{id}~{count}");
        }
        let sig_hash = match raw.sig_end {
            Some(sig_end) if sig_end > raw.node_start => {
                hash::b3(&normalize_whitespace(&src[raw.node_start..sig_end]))
            }
            _ => hash::b3(&src[raw.node_start..raw.node_end]),
        };
        let body_hash = if raw.container {
            own_hash(i + 1)
        } else {
            hash::b3(&src[raw.start..raw.end])
        };
        let parent_id = raw.parent.map_or("", |p| entities[p + 1].id.as_str());
        let indent_scoped = language.is_some_and(|l| spec(l).indent_scoped);
        let scope = if indent_scoped {
            format!("{parent_id}@{}", raw.column)
        } else {
            parent_id.to_string()
        };
        meta.push(Meta {
            container: raw.container,
            parent: raw.parent.map_or(0, |p| p + 1),
            scope,
            depth: if indent_scoped { raw.column } else { 0 },
            candidates: raw.candidates.clone(),
        });
        entities.push(Entity {
            id,
            path: path.to_string(),
            kind: raw.kind,
            name: raw.name.clone(),
            start_line: line_of(raw.start),
            end_line: line_of(raw.end.saturating_sub(1).max(raw.start)),
            start_byte: raw.start,
            end_byte: raw.end,
            sig_hash,
            body_hash,
            refs: Vec::new(),
        });
    }

    FileIndex {
        path: path.to_string(),
        language,
        entities,
        chunks,
        parse,
        meta,
    }
}

/// Fill in `refs` for every entity: the names it uses that are names of
/// entities somewhere in `files`. Call it once per index run, after every
/// file has been indexed.
pub fn resolve_refs(files: &mut [FileIndex]) {
    let names: HashSet<String> = files
        .iter()
        .flat_map(|f| f.entities[1..].iter().map(|e| e.name.clone()))
        .collect();
    for file in files {
        for (entity, meta) in file.entities.iter_mut().zip(&file.meta) {
            entity.refs = meta
                .candidates
                .iter()
                .filter(|c| names.contains(*c))
                .cloned()
                .collect();
        }
    }
}

/// One edge of the coupling graph: `from` uses `to`.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize)]
pub struct Edge {
    /// Id of the entity that uses the other.
    pub from: String,
    /// Id of the entity that is used.
    pub to: String,
}

/// Turn `refs` (names) into edges between entity ids. A name defined in the
/// same file wins over the same name in other files, which is how a `static`
/// function shadows nothing but keeps its edges local. Otherwise every
/// entity with that name is a target: the prototype in the header and the
/// definition in the source file both.
pub fn coupling_edges(files: &[FileIndex]) -> Vec<Edge> {
    let mut by_name: HashMap<&str, Vec<&Entity>> = HashMap::new();
    for entity in files.iter().flat_map(|f| &f.entities[1..]) {
        by_name
            .entry(entity.name.as_str())
            .or_default()
            .push(entity);
    }
    let mut edges = Vec::new();
    for entity in files.iter().flat_map(|f| &f.entities[1..]) {
        for name in &entity.refs {
            let Some(targets) = by_name.get(name.as_str()) else {
                continue;
            };
            let local = targets.iter().any(|t| t.path == entity.path);
            for target in targets {
                if target.id != entity.id && (!local || target.path == entity.path) {
                    edges.push(Edge {
                        from: entity.id.clone(),
                        to: target.id.clone(),
                    });
                }
            }
        }
    }
    edges.sort();
    edges.dedup();
    edges
}

/// Helpers shared by the grammar modules.
pub(crate) mod util {
    use tree_sitter::Node;

    pub(crate) fn text(node: Node<'_>, src: &[u8]) -> String {
        String::from_utf8_lossy(&src[node.byte_range()]).into_owned()
    }

    pub(crate) fn field_text(node: Node<'_>, field: &str, src: &[u8]) -> Option<String> {
        node.child_by_field_name(field).map(|n| text(n, src))
    }

    /// `Container.name` for a member, `name` at file level.
    pub(crate) fn qualify(container: Option<&str>, name: &str) -> String {
        match container {
            Some(container) => format!("{container}.{name}"),
            None => name.to_string(),
        }
    }

    pub(crate) fn never(_: &str) -> bool {
        false
    }
}

#[cfg(test)]
mod tests;

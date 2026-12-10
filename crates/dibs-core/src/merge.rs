//! The entity merge: a three-way merge that works on entities instead of
//! lines (PROTOCOL.md section 6).
//!
//! # How it works
//!
//! Each version of the file is cut into tokens. An entity chunk is one
//! token, and its key is the entity id, whatever its text. Text between
//! entities is cut into lines, and the key of a line is its content. So the
//! three versions become three short sequences in which an entity keeps its
//! identity when its body changes.
//!
//! 1. A sequence merge (diff3) of the three token sequences decides the
//!    order: which entities and which lines between them survive, and where.
//!    A function that one side moved is a deletion in one place and an
//!    insertion in another, for the same id.
//! 2. Each entity is merged on its own, by id: unchanged on one side takes
//!    the other side, the same change twice is taken once, and different
//!    changes go through a line merge inside that entity only.
//! 3. Where both sides changed the token sequence at the same place, and all
//!    that is involved is entities and blank lines, both sets of changes are
//!    kept, ours first. This is the case a line merge gets wrong most often:
//!    two people add different functions in the same place.
//! 4. The result is parsed again. A result that parses worse than its inputs,
//!    or that does not hold exactly the entities that were merged, is not
//!    used.
//!
//! # What keeps it honest
//!
//! * A file without a grammar, or one whose file-level structure did not
//!   parse, gets a plain line merge of the whole file.
//! * Every entity ends up in a clean result exactly once. An entity that
//!   both sides added in different places is kept once. One that both sides
//!   moved to different places is a conflict, shown at both places.
//! * When the entity merge reports a conflict and the plain line merge is
//!   clean and sound, the line merge wins (see [`MergeOptions::line_rescue`]).
//!   Sound means: it parses no worse than the inputs and defines no entity
//!   more often than either side does.
//!
//! Everything here is a pure function of the three inputs. There is no
//! shared state, and the same inputs always give the same bytes.

use std::collections::{HashMap, HashSet};
use std::ops::Range;

use imara_diff::Token;
use serde::Serialize;

use crate::diff3::{Interner, Markers, Region, RegionKind, diff3, eol_of, merge_lines};
use crate::entity::file_entity_id;
use crate::index::{FileIndex, ParseReport, is_blank, lines, scan};

/// Reason strings used in [`Conflict::reason`]. They are part of the JSON
/// output, so they stay stable.
pub mod reason {
    /// Both sides changed the same lines of one entity, or of a file that
    /// was merged by lines.
    pub const SAME_LINES: &str = "both sides changed the same lines";
    /// One side deleted the entity and the other changed it.
    pub const DELETED_AND_CHANGED: &str = "deleted on one side, changed on the other";
    /// Both sides added an entity with this id, with different text.
    pub const ADDED_TWICE: &str = "added on both sides with different content";
    /// Both sides changed the text around the same place, and more than
    /// entities and blank lines is involved.
    pub const SAME_PLACE: &str = "both sides changed the same place";
    /// Both sides moved the entity, to different places.
    pub const MOVED_TWICE: &str = "moved to different places on each side";
    /// The merged file parses worse than its inputs.
    pub const DOES_NOT_PARSE: &str = "result does not parse";
    /// The merged file would not have the entities a merge of the two sides
    /// must have: one is defined twice, or one ended up inside another.
    pub const WRONG_ENTITIES: &str = "result would not have the entities of both sides";
}

/// Knobs for [`merge_files`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MergeOptions {
    /// Labels and width of conflict markers.
    pub markers: Markers,
    /// When the entity merge ends in a conflict, try a plain line merge of
    /// the whole file. If that is clean, parses no worse than the inputs and
    /// duplicates no entity, use it. On by default: it makes "conflict here"
    /// imply "conflict in a line merge". The usual case it catches is a
    /// rename on one side and a body edit on the other.
    pub line_rescue: bool,
}

impl Default for MergeOptions {
    fn default() -> Self {
        MergeOptions {
            markers: Markers::default(),
            line_rescue: true,
        }
    }
}

/// One conflict in a merge result.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Conflict {
    /// The entity the conflict is in. The file entity when it is in the text
    /// between entities, or when the file was merged by lines.
    pub entity: String,
    /// One of the strings in [`reason`].
    pub reason: String,
}

/// Counters for one merge.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
pub struct MergeStats {
    /// Distinct entity ids over the three versions (leaf entities, the ones
    /// that own a chunk).
    pub entities_total: usize,
    /// Entities only ours changed, added or deleted.
    pub taken_ours: usize,
    /// Entities only theirs changed, added or deleted.
    pub taken_theirs: usize,
    /// Entities both sides changed in the same way.
    pub identical: usize,
    /// Entities both sides changed differently, merged cleanly by lines.
    pub line_merged: usize,
    /// Conflicts in the result. Equal to the length of the conflict list.
    pub conflicted: usize,
    /// Entities of the base whose position among the others changed.
    pub order_changes: usize,
    /// The result is a plain line merge of the whole file: no grammar, a
    /// file that did not parse at file level, an order the entity merge
    /// could not settle, or a rescue.
    pub fallback_whole_file: bool,
    /// The entity merge ended in a conflict, or in a file that does not
    /// parse, and the plain line merge was clean and sound.
    pub rescued_by_line_merge: bool,
}

/// The result of [`merge_files`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MergeOutcome {
    /// No conflicts.
    pub clean: bool,
    /// The merged file. When not clean it holds Git-style conflict markers.
    pub merged: Vec<u8>,
    /// Every conflict, in file order.
    pub conflicts: Vec<Conflict>,
    /// Counters.
    pub stats: MergeStats,
}

/// Merge `ours` and `theirs`, two versions of the file at `path` that both
/// descend from `base`. The path picks the grammar and appears in entity
/// ids. Nothing is read from disk.
///
/// Safe to call from many threads at once.
pub fn merge_files(
    path: &str,
    base: &[u8],
    ours: &[u8],
    theirs: &[u8],
    options: &MergeOptions,
) -> MergeOutcome {
    let indexes = [
        scan(path, base, false),
        scan(path, ours, false),
        scan(path, theirs, false),
    ];
    let trusted = indexes
        .iter()
        .all(|i| i.language.is_some() && i.parse.structural_errors == 0);
    if !trusted {
        return whole_file(path, base, ours, theirs, options);
    }
    let mut outcome = match merge_entities(path, [base, ours, theirs], &indexes, &options.markers) {
        Ok(outcome) => outcome,
        Err(failure) => {
            return guarded_whole_file(path, base, ours, theirs, options, &indexes, failure);
        }
    };
    if !outcome.clean && options.line_rescue {
        let lined = merge_lines(base, ours, theirs, &options.markers);
        if lined.conflicts == 0 && soundness(path, &lined.merged, &indexes).is_ok() {
            outcome.stats.conflicted = 0;
            outcome.stats.fallback_whole_file = true;
            outcome.stats.rescued_by_line_merge = true;
            return MergeOutcome {
                clean: true,
                merged: lined.merged,
                conflicts: Vec::new(),
                stats: outcome.stats,
            };
        }
    }
    outcome
}

/// The fallback: a line merge of the whole file.
fn whole_file(
    path: &str,
    base: &[u8],
    ours: &[u8],
    theirs: &[u8],
    options: &MergeOptions,
) -> MergeOutcome {
    let lined = merge_lines(base, ours, theirs, &options.markers);
    let conflict = Conflict {
        entity: file_entity_id(path),
        reason: reason::SAME_LINES.to_string(),
    };
    MergeOutcome {
        clean: lined.conflicts == 0,
        merged: lined.merged,
        conflicts: vec![conflict; lined.conflicts],
        stats: MergeStats {
            conflicted: lined.conflicts,
            fallback_whole_file: true,
            ..MergeStats::default()
        },
    }
}

/// The fallback for a file that has entities, when the entity merge could
/// not produce a result. A clean line merge is only accepted if it is sound
/// (see [`soundness`]). Otherwise the result is a conflict between the two
/// whole files: writing a broken file as if it were merged would hide the
/// problem from the check that runs next.
///
/// `entity_failure` is what went wrong in the entity merge, if that is
/// worth telling: it becomes the first conflict.
fn guarded_whole_file(
    path: &str,
    base: &[u8],
    ours: &[u8],
    theirs: &[u8],
    options: &MergeOptions,
    indexes: &[FileIndex; 3],
    entity_failure: Option<&'static str>,
) -> MergeOutcome {
    let mut outcome = whole_file(path, base, ours, theirs, options);
    let failure = if outcome.clean {
        match soundness(path, &outcome.merged, indexes) {
            Ok(()) => {
                outcome.stats.rescued_by_line_merge = entity_failure.is_some();
                return outcome;
            }
            Err(unsound) => {
                outcome.merged.clear();
                options
                    .markers
                    .write(&mut outcome.merged, ours, theirs, eol_of(ours));
                Some(entity_failure.unwrap_or(unsound))
            }
        }
    } else {
        entity_failure
    };
    if let Some(failure) = failure {
        outcome.conflicts.insert(
            0,
            Conflict {
                entity: file_entity_id(path),
                reason: failure.to_string(),
            },
        );
    }
    outcome.clean = false;
    outcome.stats.conflicted = outcome.conflicts.len();
    outcome
}

/// The merged file may have parse errors only to the extent its inputs had.
/// With clean inputs that means none. With inputs that already had errors
/// inside entities (macros the grammar cannot read), the result may carry
/// the errors of both sides, counting the ones from the base once.
fn parses_no_worse(result: &ParseReport, [base, ours, theirs]: &[ParseReport; 3]) -> bool {
    let both = (ours.error_nodes + theirs.error_nodes).saturating_sub(base.error_nodes);
    let allowed = ours.error_nodes.max(theirs.error_nodes).max(both);
    result.structural_errors == 0 && result.error_nodes <= allowed
}

/// A clean line merge is accepted in place of the entity merge only if it
/// parses no worse than the inputs and has the entities one expects of a
/// merge: nothing that neither side has, everything both sides have, and
/// everything one side added. This catches the classic bad line merges: a
/// function that both sides added in different places and that is now
/// defined twice, and a block that ended up inside another one.
fn soundness(path: &str, merged: &[u8], indexes: &[FileIndex; 3]) -> Result<(), &'static str> {
    let result = scan(path, merged, false);
    let reports = [indexes[0].parse, indexes[1].parse, indexes[2].parse];
    if !parses_no_worse(&result.parse, &reports) {
        return Err(reason::DOES_NOT_PARSE);
    }
    let ids = |index: &'_ FileIndex| -> HashSet<String> {
        index.entities[1..].iter().map(|e| e.id.clone()).collect()
    };
    let [base, ours, theirs] = [ids(&indexes[0]), ids(&indexes[1]), ids(&indexes[2])];
    let result = ids(&result);
    let nothing_new = result
        .iter()
        .all(|id| ours.contains(id) || theirs.contains(id));
    let nothing_lost = ours.union(&theirs).all(|id| {
        let wanted = !base.contains(id) || (ours.contains(id) && theirs.contains(id));
        !wanted || result.contains(id)
    });
    if nothing_new && nothing_lost {
        Ok(())
    } else {
        Err(reason::WRONG_ENTITIES)
    }
}

/// The key of a token: what makes two tokens "the same" for the order merge.
#[derive(Clone, Copy, PartialEq, Eq, Hash)]
enum Key<'a> {
    Line(&'a [u8]),
    Entity(&'a str),
}

/// One version of the file as tokens.
struct Side<'a> {
    src: &'a [u8],
    index: &'a FileIndex,
    /// Byte range of each token, and the entity index for entity tokens.
    tokens: Vec<(Range<usize>, Option<usize>)>,
    keys: Vec<Token>,
    /// Token position of each entity, by id.
    by_id: HashMap<&'a str, usize>,
}

impl<'a> Side<'a> {
    fn new(src: &'a [u8], index: &'a FileIndex, interner: &mut Interner<Key<'a>>) -> Side<'a> {
        let mut side = Side {
            src,
            index,
            tokens: Vec::new(),
            keys: Vec::new(),
            by_id: HashMap::new(),
        };
        for chunk in &index.chunks {
            match chunk.entity {
                Some(e) => {
                    let id = index.entities[e].id.as_str();
                    side.by_id.insert(id, side.tokens.len());
                    side.tokens.push((chunk.start..chunk.end, Some(e)));
                    side.keys.push(interner.intern(Key::Entity(id)));
                }
                None => {
                    let mut start = chunk.start;
                    for line in lines(&src[chunk.start..chunk.end]) {
                        side.tokens.push((start..start + line.len(), None));
                        side.keys.push(interner.intern(Key::Line(line)));
                        start += line.len();
                    }
                }
            }
        }
        side
    }

    fn text(&self, token: usize) -> &'a [u8] {
        &self.src[self.tokens[token].0.clone()]
    }

    fn id(&self, token: usize) -> Option<&'a str> {
        self.tokens[token]
            .1
            .map(|e| self.index.entities[e].id.as_str())
    }

    fn entity_text(&self, id: &str) -> Option<&'a [u8]> {
        self.by_id.get(id).map(|&t| self.text(t))
    }

    fn ids_in(&self, range: Range<usize>) -> impl Iterator<Item = &'a str> + '_ {
        range.filter_map(|t| self.id(t))
    }

    /// Entities and blank lines only: the shape of region where both sides'
    /// changes can be kept side by side.
    fn is_simple(&self, mut range: Range<usize>) -> bool {
        range.all(|t| self.tokens[t].1.is_some() || is_blank(self.text(t)))
    }

    /// The scopes of the entities in a range.
    fn scopes(&self, range: Range<usize>) -> impl Iterator<Item = &'a str> + '_ {
        range
            .filter_map(|t| self.tokens[t].1)
            .map(|e| self.index.meta[e].scope.as_str())
    }

    /// The entities of a simple region, each with the blank lines before
    /// it, and the blank lines after the last one.
    fn units(&self, range: Range<usize>, who: Who) -> (Vec<Unit<'a>>, &'a [u8]) {
        let Some(last) = range.clone().next_back() else {
            return (Vec::new(), b"");
        };
        let mut units = Vec::new();
        let mut from = self.tokens[range.start].0.start;
        for t in range {
            let (bytes, entity) = &self.tokens[t];
            if let Some(e) = *entity {
                units.push(Unit {
                    blank: &self.src[from..bytes.start],
                    id: self.index.entities[e].id.as_str(),
                    who,
                    depth: self.index.meta[e].depth,
                    scope: self.index.meta[e].scope.as_str(),
                });
                from = bytes.end;
            }
        }
        (units, &self.src[from..self.tokens[last].0.end])
    }

    /// The tokens of a simple region as entities and runs of blank lines.
    fn items(&self, range: Range<usize>, who: Who) -> Vec<Item<'a>> {
        let mut items: Vec<Item<'a>> = Vec::new();
        for t in range {
            match (self.id(t), items.last_mut()) {
                (Some(id), _) => items.push(Item::Entity(id, who)),
                (None, Some(Item::Blank(run))) => run.extend_from_slice(self.text(t)),
                (None, _) => items.push(Item::Blank(self.text(t).to_vec())),
            }
        }
        items
    }
}

/// An added entity with the blank lines its side put before it.
struct Unit<'a> {
    blank: &'a [u8],
    id: &'a str,
    who: Who,
    depth: usize,
    scope: &'a str,
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum Item<'a> {
    Entity(&'a str, Who),
    Blank(Vec<u8>),
}

impl Item<'_> {
    fn is_blank(&self) -> bool {
        matches!(self, Item::Blank(_))
    }
}

/// What the three-way merge of one entity came to.
enum Resolved<'a> {
    /// The entity is in the result with this text.
    Text(std::borrow::Cow<'a, [u8]>),
    /// The entity is not in the result.
    Deleted,
    /// The entity is in the result as a conflict block.
    Conflict(Vec<u8>, &'static str),
}

/// Merge one entity by id. The second value says which counter it adds to.
fn resolve<'a>(
    base: Option<&'a [u8]>,
    ours: Option<&'a [u8]>,
    theirs: Option<&'a [u8]>,
    markers: &Markers,
    stats: &mut MergeStats,
) -> Resolved<'a> {
    use std::borrow::Cow::{Borrowed, Owned};
    let delete_conflict = |ours: &[u8], theirs: &[u8]| {
        let mut block = Vec::new();
        let kept = if ours.is_empty() { theirs } else { ours };
        markers.write(&mut block, ours, theirs, eol_of(kept));
        Resolved::Conflict(block, reason::DELETED_AND_CHANGED)
    };
    match (base, ours, theirs) {
        (_, Some(o), Some(t)) if o == t => {
            if base != Some(o) {
                stats.identical += 1;
            }
            Resolved::Text(Borrowed(o))
        }
        (Some(b), Some(o), Some(t)) if o == b => {
            stats.taken_theirs += 1;
            Resolved::Text(Borrowed(t))
        }
        (Some(b), Some(o), Some(t)) if t == b => {
            stats.taken_ours += 1;
            Resolved::Text(Borrowed(o))
        }
        (b, Some(o), Some(t)) => {
            // Both changed it, or both added it. Lines decide.
            let lined = merge_lines(b.unwrap_or_default(), o, t, markers);
            if lined.conflicts == 0 {
                stats.line_merged += 1;
                Resolved::Text(Owned(lined.merged))
            } else if b.is_some() {
                Resolved::Conflict(lined.merged, reason::SAME_LINES)
            } else {
                Resolved::Conflict(lined.merged, reason::ADDED_TWICE)
            }
        }
        (None, Some(o), None) => {
            stats.taken_ours += 1;
            Resolved::Text(Borrowed(o))
        }
        (None, None, Some(t)) => {
            stats.taken_theirs += 1;
            Resolved::Text(Borrowed(t))
        }
        (Some(b), None, Some(t)) if t == b => {
            stats.taken_ours += 1;
            Resolved::Deleted
        }
        (Some(b), Some(o), None) if o == b => {
            stats.taken_theirs += 1;
            Resolved::Deleted
        }
        (Some(_), None, Some(t)) => delete_conflict(b"", t),
        (Some(_), Some(o), None) => delete_conflict(o, b""),
        (Some(_), None, None) => {
            stats.identical += 1;
            Resolved::Deleted
        }
        (None, None, None) => Resolved::Deleted,
    }
}

/// Which side put a token where it is.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Who {
    Ours,
    Theirs,
}

/// An entity that the two sides put in different places.
#[derive(Clone, Copy)]
enum Contest {
    /// Both sides added it. It is kept once, at the first of the two places.
    Added,
    /// Both sides moved it. There is no order that honors both, so each
    /// place shows it as one side of a conflict.
    Moved,
}

/// Collects the merged file from the regions of the order merge.
struct Assembler<'a, 'r> {
    base: &'r Side<'a>,
    ours: &'r Side<'a>,
    theirs: &'r Side<'a>,
    resolved: &'r HashMap<&'a str, Resolved<'a>>,
    contested: &'r HashMap<&'a str, Contest>,
    markers: &'r Markers,
    eol: &'static [u8],
    file: String,
    out: Vec<u8>,
    /// How often each entity was given a place of its own.
    placed: HashMap<&'a str, u32>,
    /// Entities that appear inside a conflict block around several tokens.
    in_blocks: HashSet<&'a str>,
    /// Entities in the order they were placed.
    order: Vec<&'a str>,
    conflicts: Vec<Conflict>,
}

impl<'a, 'r> Assembler<'a, 'r> {
    /// Walk the regions of the order merge and collect the result.
    /// `contested` holds the entities a first run placed twice.
    fn run(
        [base, ours, theirs]: [&'r Side<'a>; 3],
        resolved: &'r HashMap<&'a str, Resolved<'a>>,
        contested: &'r HashMap<&'a str, Contest>,
        markers: &'r Markers,
        regions: &[Region],
    ) -> Self {
        let mut asm = Assembler {
            base,
            ours,
            theirs,
            resolved,
            contested,
            markers,
            eol: eol_of(ours.src),
            file: file_entity_id(&base.index.path),
            out: Vec::with_capacity(ours.src.len().max(theirs.src.len())),
            placed: HashMap::new(),
            in_blocks: HashSet::new(),
            order: Vec::new(),
            conflicts: Vec::new(),
        };
        for region in regions {
            asm.region(region);
        }
        asm
    }

    fn region(&mut self, region: &Region) {
        let (base, ours, theirs) = (self.base, self.ours, self.theirs);
        let (b, o, t) = (
            region.base.clone(),
            region.ours.clone(),
            region.theirs.clone(),
        );
        match region.kind {
            RegionKind::Stable | RegionKind::Same => self.place_tokens(ours, o, Who::Ours),
            RegionKind::Ours => {
                self.place_tokens(ours, o, Who::Ours);
                self.place_delete_conflicts(b, ours, Who::Theirs);
            }
            RegionKind::Theirs => {
                self.place_tokens(theirs, t, Who::Theirs);
                self.place_delete_conflicts(b, theirs, Who::Ours);
            }
            RegionKind::Conflict => {
                let simple = base.is_simple(b.clone())
                    && ours.is_simple(o.clone())
                    && theirs.is_simple(t.clone());
                let kept = simple
                    && if base.ids_in(b.clone()).next().is_none() {
                        self.insert_both(o.clone(), t.clone())
                    } else {
                        let scopes: HashSet<&str> = base
                            .scopes(b.clone())
                            .chain(ours.scopes(o.clone()))
                            .chain(theirs.scopes(t.clone()))
                            .collect();
                        scopes.len() <= 1 && {
                            self.keep_both(b, o.clone(), t.clone());
                            true
                        }
                    };
                if !kept {
                    self.conflict_block(o, t);
                }
            }
        }
    }

    /// Put an entity at the current position. `who` is the side whose order
    /// puts it here.
    fn place(&mut self, id: &'a str, who: Who) {
        let resolved = &self.resolved[id];
        if matches!(resolved, Resolved::Deleted) {
            return;
        }
        let times = self.placed.entry(id).or_default();
        *times += 1;
        match self.contested.get(id) {
            Some(Contest::Added) if *times > 1 => return,
            Some(Contest::Moved) => {
                let side = match who {
                    Who::Ours => self.ours,
                    Who::Theirs => self.theirs,
                };
                let text: &[u8] = match resolved {
                    Resolved::Text(merged) => merged,
                    _ => side.entity_text(id).unwrap_or_default(),
                };
                let (o, t): (&[u8], &[u8]) = match who {
                    Who::Ours => (text, b""),
                    Who::Theirs => (b"", text),
                };
                self.markers.write(&mut self.out, o, t, eol_of(text));
                self.conflict(id, reason::MOVED_TWICE);
            }
            _ => match resolved {
                Resolved::Text(text) => self.out.extend_from_slice(text),
                Resolved::Conflict(block, why) => {
                    self.out.extend_from_slice(block);
                    self.conflict(id, why);
                }
                Resolved::Deleted => {}
            },
        }
        self.order.push(id);
    }

    fn conflict(&mut self, entity: &str, reason: &str) {
        self.conflicts.push(Conflict {
            entity: entity.to_string(),
            reason: reason.to_string(),
        });
    }

    /// Put a stretch of one side's tokens at the current position.
    fn place_tokens(&mut self, side: &Side<'a>, range: Range<usize>, who: Who) {
        for t in range {
            match side.id(t) {
                Some(id) => self.place(id, who),
                None => self.out.extend_from_slice(side.text(t)),
            }
        }
    }

    /// An entity that one side deleted and the other changed has no token
    /// on the deleting side. Show the conflict where the entity used to be.
    fn place_delete_conflicts(&mut self, range: Range<usize>, deleter: &Side<'a>, keeper: Who) {
        for id in self.base.ids_in(range) {
            if self.is_delete_conflict(id, deleter) {
                self.place(id, keeper);
            }
        }
    }

    fn is_delete_conflict(&self, id: &str, deleter: &Side<'a>) -> bool {
        !deleter.by_id.contains_key(id) && matches!(self.resolved[id], Resolved::Conflict(..))
    }

    /// Both sides only added entities here, and blank lines. Keep them all,
    /// each entity with the blank lines its own side put before it, ours
    /// first.
    ///
    /// In a language where indentation ends a block, the place where a block
    /// ends is also the place right after the block. There an entity of the
    /// block goes before one that follows the block, whoever added it.
    ///
    /// Returns false, having done nothing, when the entities cannot be put
    /// in an order with confidence.
    fn insert_both(&mut self, ours_range: Range<usize>, theirs_range: Range<usize>) -> bool {
        let (mut units, ours_tail) = self.ours.units(ours_range, Who::Ours);
        let (theirs_units, theirs_tail) = self.theirs.units(theirs_range, Who::Theirs);
        let deeper_first = |units: &[Unit<'_>]| units.windows(2).all(|w| w[0].depth >= w[1].depth);
        if !deeper_first(&units) || !deeper_first(&theirs_units) {
            return false;
        }
        // Blank lines to put before an entity that has none of its own and
        // follows one from the other side: whatever its side uses here.
        let first_blank = |units: &[Unit<'a>], tail: &'a [u8]| {
            let mut runs = units.iter().map(|u| u.blank).chain([tail]);
            runs.find(|run| !run.is_empty()).unwrap_or_default()
        };
        let ours_blank = first_blank(&units, ours_tail);
        let theirs_blank = first_blank(&theirs_units, theirs_tail);
        let or = |first: &'a [u8], second: &'a [u8]| if first.is_empty() { second } else { first };

        units.extend(theirs_units);
        units.sort_by_key(|unit| std::cmp::Reverse(unit.depth));
        let one_block_per_depth = units
            .windows(2)
            .all(|w| w[0].depth != w[1].depth || w[0].scope == w[1].scope);
        if !one_block_per_depth {
            return false;
        }

        let mut last = None;
        for unit in units {
            if !unit.blank.is_empty() {
                self.out.extend_from_slice(unit.blank);
            } else if last.is_some_and(|who| who != unit.who) {
                self.out.extend_from_slice(match unit.who {
                    Who::Ours => or(ours_blank, theirs_blank),
                    Who::Theirs => or(theirs_blank, ours_blank),
                });
            }
            self.place(unit.id, unit.who);
            last = Some(unit.who);
        }
        self.out.extend_from_slice(match last {
            Some(Who::Theirs) => or(theirs_tail, ours_tail),
            _ => or(ours_tail, theirs_tail),
        });
        true
    }

    /// Both sides changed a stretch that holds only entities and blank
    /// lines, all in one scope, and some of the entities were there before.
    /// Keep what both did: start from one side's version of the stretch,
    /// take out what the other side removed, and add what the other side
    /// added. Ours goes first.
    fn keep_both(
        &mut self,
        base_range: Range<usize>,
        ours_range: Range<usize>,
        theirs_range: Range<usize>,
    ) {
        let (base, ours, theirs) = (self.base, self.ours, self.theirs);
        let base_ids: HashSet<&str> = base.ids_in(base_range.clone()).collect();
        let ours_ids: HashSet<&str> = ours.ids_in(ours_range.clone()).collect();
        let theirs_ids: HashSet<&str> = theirs.ids_in(theirs_range.clone()).collect();
        let ours_items = ours.items(ours_range.clone(), Who::Ours);
        let theirs_items = theirs.items(theirs_range.clone(), Who::Theirs);
        // Blank lines to put before an entity that is added to the frame:
        // whatever this stretch already uses between entities.
        let separator = ours_items
            .iter()
            .chain(&theirs_items)
            .chain(&base.items(base_range, Who::Ours))
            .find(|item| item.is_blank())
            .cloned();

        // The frame is ours, unless ours has no entity here and theirs does.
        let ours_frames = !ours_ids.is_empty() || theirs_ids.is_empty();
        let (mut items, frame, frame_ids, other, other_ids, other_range, other_who) = if ours_frames
        {
            (
                ours_items,
                ours,
                &ours_ids,
                theirs,
                &theirs_ids,
                theirs_range,
                Who::Theirs,
            )
        } else {
            (
                theirs_items,
                theirs,
                &theirs_ids,
                ours,
                &ours_ids,
                ours_range,
                Who::Ours,
            )
        };

        // Take out what the other side took away from here, deleted or
        // moved elsewhere. A delete against a change stays, as a conflict.
        let mut k = 0;
        while k < items.len() {
            let gone = matches!(items[k], Item::Entity(id, _)
                if base_ids.contains(id)
                    && !other_ids.contains(id)
                    && !self.is_delete_conflict(id, other));
            if !gone {
                k += 1;
                continue;
            }
            items.remove(k);
            // Take one neighbouring run of blank lines with it, unless that
            // would glue two entities together.
            if items.get(k).is_some_and(Item::is_blank) && (k == 0 || items[k - 1].is_blank()) {
                items.remove(k);
            }
        }

        // Add what the other side added here, after the frame's entities
        // and before its trailing blank lines.
        let added: Vec<&str> = other
            .ids_in(other_range)
            .filter(|&id| {
                !frame_ids.contains(id)
                    && (!base_ids.contains(id) || self.is_delete_conflict(id, frame))
            })
            .collect();
        let mut at = items.len();
        while at > 0 && items[at - 1].is_blank() {
            at -= 1;
        }
        let mut insert = Vec::new();
        for (n, id) in added.into_iter().enumerate() {
            if let Some(separator) = separator.clone().filter(|_| at > 0 || n > 0) {
                insert.push(separator);
            }
            insert.push(Item::Entity(id, other_who));
        }
        items.splice(at..at, insert);

        for item in items {
            match item {
                Item::Entity(id, who) => self.place(id, who),
                Item::Blank(text) => self.out.extend_from_slice(&text),
            }
        }
    }

    /// Both sides changed a stretch in ways that cannot be kept side by
    /// side. Tokens the two sides share at the start and the end stay
    /// outside the block.
    fn conflict_block(&mut self, ours_range: Range<usize>, theirs_range: Range<usize>) {
        let (ours, theirs) = (self.ours, self.theirs);
        let (o, t) = (
            &ours.keys[ours_range.clone()],
            &theirs.keys[theirs_range.clone()],
        );
        let prefix = o.iter().zip(t).take_while(|(a, b)| a == b).count();
        let suffix = o[prefix..]
            .iter()
            .rev()
            .zip(t[prefix..].iter().rev())
            .take_while(|(a, b)| a == b)
            .count();
        self.place_tokens(ours, ours_range.start..ours_range.start + prefix, Who::Ours);

        let mut inside = Vec::new();
        let ours_text = self.render(
            ours,
            ours_range.start + prefix..ours_range.end - suffix,
            &mut inside,
        );
        let theirs_text = self.render(
            theirs,
            theirs_range.start + prefix..theirs_range.end - suffix,
            &mut inside,
        );
        self.markers
            .write(&mut self.out, &ours_text, &theirs_text, self.eol);
        inside.sort_unstable();
        inside.dedup();
        if inside.is_empty() {
            let file = self.file.clone();
            self.conflict(&file, reason::SAME_PLACE);
        }
        for id in inside {
            if self.in_blocks.insert(id) {
                self.order.push(id);
            }
            self.conflict(id, reason::SAME_PLACE);
        }

        self.place_tokens(ours, ours_range.end - suffix..ours_range.end, Who::Ours);
    }

    /// One side of a conflict block: the tokens as text. An entity whose own
    /// merge is clean is shown merged, so that picking this side of the
    /// block does not lose the other side's edit inside it.
    fn render(&self, side: &Side<'a>, range: Range<usize>, inside: &mut Vec<&'a str>) -> Vec<u8> {
        let mut text = Vec::new();
        for t in range {
            match side.id(t) {
                Some(id) => {
                    inside.push(id);
                    match &self.resolved[id] {
                        Resolved::Text(merged) => text.extend_from_slice(merged),
                        _ => text.extend_from_slice(side.text(t)),
                    }
                }
                None => text.extend_from_slice(side.text(t)),
            }
        }
        text
    }
}

/// The entity merge proper. An error means it has no result to offer and
/// the caller falls back to lines. The error carries the reason when the
/// reason is worth reporting.
fn merge_entities(
    path: &str,
    sources: [&[u8]; 3],
    indexes: &[FileIndex; 3],
    markers: &Markers,
) -> Result<MergeOutcome, Option<&'static str>> {
    let mut interner = Interner::new();
    let base = Side::new(sources[0], &indexes[0], &mut interner);
    let ours = Side::new(sources[1], &indexes[1], &mut interner);
    let theirs = Side::new(sources[2], &indexes[2], &mut interner);

    // Merge every entity by id. The order of this list fixes the order of
    // everything that is counted, so the result does not depend on hash
    // map iteration.
    let mut ids: Vec<&str> = Vec::new();
    let mut known = HashSet::new();
    for side in [&base, &ours, &theirs] {
        for id in side.ids_in(0..side.tokens.len()) {
            if known.insert(id) {
                ids.push(id);
            }
        }
    }
    let mut stats = MergeStats {
        entities_total: ids.len(),
        ..MergeStats::default()
    };
    let resolved: HashMap<&str, Resolved<'_>> = ids
        .iter()
        .map(|&id| {
            let texts = (
                base.entity_text(id),
                ours.entity_text(id),
                theirs.entity_text(id),
            );
            (id, resolve(texts.0, texts.1, texts.2, markers, &mut stats))
        })
        .collect();

    let regions = diff3(&base.keys, &ours.keys, &theirs.keys, interner.len());
    let sides = [&base, &ours, &theirs];

    // First find out whether the two sides put any entity in two different
    // places. If so, assemble again knowing which ones.
    let uncontested = HashMap::new();
    let mut asm = Assembler::run(sides, &resolved, &uncontested, markers, &regions);
    let contested: HashMap<&str, Contest> = ids
        .iter()
        .filter(|id| asm.placed.get(*id).is_some_and(|&times| times > 1))
        .map(|&id| {
            let kind = if base.by_id.contains_key(id) {
                Contest::Moved
            } else {
                Contest::Added
            };
            (id, kind)
        })
        .collect();
    if !contested.is_empty() {
        asm = Assembler::run(sides, &resolved, &contested, markers, &regions);
    }

    // Every entity that survives must have a place in the result.
    let survives = |id: &str| !matches!(resolved[id], Resolved::Deleted);
    let lost = ids
        .iter()
        .any(|id| survives(id) && !asm.placed.contains_key(id) && !asm.in_blocks.contains(id));
    if lost {
        return Err(None);
    }

    // Parse the result. It must be as well formed as the inputs and hold
    // exactly the entities that were placed: an entity that came out under
    // another id, or inside another entity, means the text was put together
    // wrongly even if it parses.
    if asm.conflicts.is_empty() {
        let result = scan(path, &asm.out, false);
        let reports = [indexes[0].parse, indexes[1].parse, indexes[2].parse];
        if !parses_no_worse(&result.parse, &reports) {
            return Err(Some(reason::DOES_NOT_PARSE));
        }
        let leaves: Vec<&str> = result
            .chunks
            .iter()
            .filter_map(|chunk| chunk.entity)
            .map(|e| result.entities[e].id.as_str())
            .collect();
        let expected = ids.iter().filter(|id| survives(id)).count();
        if leaves.len() != expected || !leaves.iter().all(|id| known.contains(id) && survives(id)) {
            return Err(Some(reason::WRONG_ENTITIES));
        }
    }

    stats.order_changes = order_changes(&base, &asm.order);
    stats.conflicted = asm.conflicts.len();
    Ok(MergeOutcome {
        clean: asm.conflicts.is_empty(),
        merged: asm.out,
        conflicts: asm.conflicts,
        stats,
    })
}

/// How many entities of the base changed their position among the others:
/// the entities common to base and result, minus the longest run of them
/// that kept its relative order.
fn order_changes(base: &Side<'_>, order: &[&str]) -> usize {
    let positions: Vec<usize> = order
        .iter()
        .filter_map(|id| base.by_id.get(id).copied())
        .collect();
    // Longest increasing subsequence, by patience sorting.
    let mut tails: Vec<usize> = Vec::new();
    for &p in &positions {
        let at = tails.partition_point(|&t| t < p);
        if at == tails.len() {
            tails.push(p);
        } else {
            tails[at] = p;
        }
    }
    positions.len() - tails.len()
}

#[cfg(test)]
mod tests;

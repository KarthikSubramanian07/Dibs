//! Three-way merge of sequences (diff3), and the line-level merge built on it.
//!
//! The algorithm is the classic one: diff the base against each side, then
//! walk the two lists of changes together. A stretch of the base that only
//! one side changed takes that side. Where changes from both sides touch,
//! the sides either made the same change or they conflict.
//!
//! Two choices are made to agree with `git merge-file`, because a merge that
//! is called "no worse than Git" has to draw the line between clean and
//! conflict in the same place:
//!
//! * Changes that are directly adjacent, with no unchanged line between
//!   them, count as touching.
//! * The diff is Myers with the sliding rule Git uses (a change that can
//!   move within a run of equal lines moves down as far as it can). The diff
//!   itself comes from the `imara-diff` crate.
//!
//! The same sequence merge runs on lines here and on entity tokens in
//! [`crate::merge`].

use std::collections::HashMap;
use std::ops::Range;

use imara_diff::{Algorithm, Diff, NoSliderHeuristic, Token};

use crate::index::lines;

/// One stretch of a three-way alignment. The three ranges cover the same
/// place in the three sequences.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Region {
    pub kind: RegionKind,
    pub base: Range<usize>,
    pub ours: Range<usize>,
    pub theirs: Range<usize>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum RegionKind {
    /// All three agree.
    Stable,
    /// Only ours differs from the base.
    Ours,
    /// Only theirs differs from the base.
    Theirs,
    /// Both differ from the base, in the same way.
    Same,
    /// Both differ from the base, in different ways.
    Conflict,
}

/// A change from the base to one side.
struct Hunk {
    base: Range<usize>,
    side: Range<usize>,
}

fn hunks(base: &[Token], side: &[Token], num_tokens: u32) -> Vec<Hunk> {
    let mut diff = Diff::default();
    diff.compute_with(Algorithm::Myers, base, side, num_tokens);
    diff.postprocess_with(base, side, NoSliderHeuristic);
    diff.hunks()
        .map(|h| Hunk {
            base: h.before.start as usize..h.before.end as usize,
            side: h.after.start as usize..h.after.end as usize,
        })
        .collect()
}

/// Align three token sequences. `num_tokens` is one more than the largest
/// token value. The regions come back in order and cover all three
/// sequences completely.
pub(crate) fn diff3(
    base: &[Token],
    ours: &[Token],
    theirs: &[Token],
    num_tokens: u32,
) -> Vec<Region> {
    let ours_hunks = hunks(base, ours, num_tokens);
    let theirs_hunks = hunks(base, theirs, num_tokens);
    let (mut i, mut j) = (0, 0);
    // How far each sequence has been consumed.
    let (mut pb, mut po, mut pt) = (0, 0, 0);
    let mut regions = Vec::new();
    loop {
        let start = match (ours_hunks.get(i), theirs_hunks.get(j)) {
            (None, None) => break,
            (Some(o), None) => o.base.start,
            (None, Some(t)) => t.base.start,
            (Some(o), Some(t)) => o.base.start.min(t.base.start),
        };
        if start > pb {
            let n = start - pb;
            regions.push(Region {
                kind: RegionKind::Stable,
                base: pb..start,
                ours: po..po + n,
                theirs: pt..pt + n,
            });
            (pb, po, pt) = (start, po + n, pt + n);
        }
        // Gather every change that touches this one, from either side. A
        // change touches the group when it starts at or before the group's
        // end, so directly adjacent changes are in.
        let mut end = start;
        let (mut ours_len, mut theirs_len) = (0, 0);
        let (mut ours_base, mut theirs_base) = (0, 0);
        loop {
            if let Some(h) = ours_hunks.get(i).filter(|h| h.base.start <= end) {
                end = end.max(h.base.end);
                ours_len += h.side.len();
                ours_base += h.base.len();
                i += 1;
            } else if let Some(h) = theirs_hunks.get(j).filter(|h| h.base.start <= end) {
                end = end.max(h.base.end);
                theirs_len += h.side.len();
                theirs_base += h.base.len();
                j += 1;
            } else {
                break;
            }
        }
        // Within the group, what a side did not change it kept from the base.
        let span = end - pb;
        let ours_range = po..po + span - ours_base + ours_len;
        let theirs_range = pt..pt + span - theirs_base + theirs_len;
        let ours_changed = ours[ours_range.clone()] != base[pb..end];
        let theirs_changed = theirs[theirs_range.clone()] != base[pb..end];
        let kind = match (ours_changed, theirs_changed) {
            (true, false) => RegionKind::Ours,
            (false, true) => RegionKind::Theirs,
            // A diff never reports a change that changes nothing, so this
            // arm is unreachable in practice. Stable is the right answer.
            (false, false) => RegionKind::Stable,
            (true, true) if ours[ours_range.clone()] == theirs[theirs_range.clone()] => {
                RegionKind::Same
            }
            (true, true) => RegionKind::Conflict,
        };
        regions.push(Region {
            kind,
            base: pb..end,
            ours: ours_range.clone(),
            theirs: theirs_range.clone(),
        });
        (pb, po, pt) = (end, ours_range.end, theirs_range.end);
    }
    if pb < base.len() {
        let n = base.len() - pb;
        regions.push(Region {
            kind: RegionKind::Stable,
            base: pb..base.len(),
            ours: po..po + n,
            theirs: pt..pt + n,
        });
    }
    fuse_equal_spans(regions, ours, theirs)
}

/// How many changed regions past a conflict to look at in [`fuse_equal_spans`].
const FUSE_LOOKAHEAD: usize = 16;

/// Resolve conflicts that exist only because the two diffs lined up
/// differently.
///
/// When both sides make the same large change, the diff against the base can
/// pair the unchanged lines differently on each side (a `}` or a blank line
/// matches in more than one place). The regions then cut the two sides at
/// different points and report conflicts, although over the whole stretch
/// the sides are equal. So for each run of changed regions that contains a
/// conflict, compare the two sides over the whole run. If they are equal,
/// both sides agree on that stretch of the result, whatever the base looked
/// like, and the run becomes one region of kind `Same`.
fn fuse_equal_spans(regions: Vec<Region>, ours: &[Token], theirs: &[Token]) -> Vec<Region> {
    if !regions.iter().any(|r| r.kind == RegionKind::Conflict) {
        return regions;
    }
    let mut out: Vec<Region> = Vec::with_capacity(regions.len());
    let mut a = 0;
    while a < regions.len() {
        let mut fused = None;
        if regions[a].kind != RegionKind::Stable {
            let mut has_conflict = regions[a].kind == RegionKind::Conflict;
            let mut changed = 0;
            for b in a + 1..regions.len() {
                if regions[b].kind == RegionKind::Stable {
                    continue;
                }
                changed += 1;
                if changed > FUSE_LOOKAHEAD {
                    break;
                }
                has_conflict |= regions[b].kind == RegionKind::Conflict;
                let o = regions[a].ours.start..regions[b].ours.end;
                let t = regions[a].theirs.start..regions[b].theirs.end;
                if has_conflict && ours[o] == theirs[t] {
                    fused = Some(b);
                }
            }
        }
        match fused {
            Some(b) => {
                out.push(Region {
                    kind: RegionKind::Same,
                    base: regions[a].base.start..regions[b].base.end,
                    ours: regions[a].ours.start..regions[b].ours.end,
                    theirs: regions[a].theirs.start..regions[b].theirs.end,
                });
                a = b + 1;
            }
            None => {
                out.push(regions[a].clone());
                a += 1;
            }
        }
    }
    out
}

/// Maps values to dense tokens, shared by the three sides of one merge.
pub(crate) struct Interner<K> {
    map: HashMap<K, Token>,
}

impl<K: std::hash::Hash + Eq> Interner<K> {
    pub(crate) fn new() -> Self {
        Interner {
            map: HashMap::new(),
        }
    }

    pub(crate) fn intern(&mut self, key: K) -> Token {
        let next = Token(self.map.len() as u32);
        *self.map.entry(key).or_insert(next)
    }

    pub(crate) fn len(&self) -> u32 {
        self.map.len() as u32
    }
}

/// Names and width of conflict markers.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Markers {
    /// Label after `<<<<<<<`.
    pub ours: String,
    /// Label after `>>>>>>>`.
    pub theirs: String,
    /// Number of marker characters. Git uses 7.
    pub size: usize,
}

impl Default for Markers {
    fn default() -> Self {
        Markers {
            ours: "ours".to_string(),
            theirs: "theirs".to_string(),
            size: 7,
        }
    }
}

impl Markers {
    /// Write one conflict block. Each side is made to end with a newline so
    /// the markers always start a line.
    pub(crate) fn write(&self, out: &mut Vec<u8>, ours: &[u8], theirs: &[u8], eol: &[u8]) {
        let marker = |out: &mut Vec<u8>, c: u8, label: &str| {
            if out.last().is_some_and(|&b| b != b'\n') {
                out.extend_from_slice(eol);
            }
            out.extend(std::iter::repeat_n(c, self.size));
            if !label.is_empty() {
                out.push(b' ');
                out.extend_from_slice(label.as_bytes());
            }
            out.extend_from_slice(eol);
        };
        marker(out, b'<', &self.ours);
        out.extend_from_slice(ours);
        marker(out, b'=', "");
        out.extend_from_slice(theirs);
        marker(out, b'>', &self.theirs);
    }
}

/// The line ending to use for conflict markers: the one the text uses.
pub(crate) fn eol_of(text: &[u8]) -> &'static [u8] {
    match text.iter().position(|&b| b == b'\n') {
        Some(i) if i > 0 && text[i - 1] == b'\r' => b"\r\n",
        _ => b"\n",
    }
}

/// The result of a line-level merge.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LineMerge {
    /// The merged text, with conflict markers where the sides conflict.
    pub merged: Vec<u8>,
    /// Number of conflict blocks. Zero means the merge is clean.
    pub conflicts: usize,
}

/// A plain three-way merge of lines, with the same clean or conflict
/// verdict as `git merge-file` and the same text when clean.
///
/// Inside a conflict, lines that both sides share at the start and at the
/// end are taken out of the block, so the markers surround only what
/// differs.
pub fn merge_lines(base: &[u8], ours: &[u8], theirs: &[u8], markers: &Markers) -> LineMerge {
    let mut interner = Interner::new();
    let mut tokenize = |text| -> (Vec<&[u8]>, Vec<Token>) {
        let split: Vec<&[u8]> = lines(text).collect();
        let tokens = split.iter().map(|&line| interner.intern(line)).collect();
        (split, tokens)
    };
    let (base_lines, base_tokens) = tokenize(base);
    let (ours_lines, ours_tokens) = tokenize(ours);
    let (theirs_lines, theirs_tokens) = tokenize(theirs);
    let regions = diff3(&base_tokens, &ours_tokens, &theirs_tokens, interner.len());

    let eol = eol_of(ours);
    let mut merged = Vec::with_capacity(ours.len().max(theirs.len()));
    let mut conflicts = 0;
    for region in regions {
        match region.kind {
            RegionKind::Stable => merged.extend(base_lines[region.base].concat()),
            RegionKind::Ours | RegionKind::Same => merged.extend(ours_lines[region.ours].concat()),
            RegionKind::Theirs => merged.extend(theirs_lines[region.theirs].concat()),
            RegionKind::Conflict => {
                let (o, t) = (&ours_lines[region.ours], &theirs_lines[region.theirs]);
                let prefix = o.iter().zip(t.iter()).take_while(|(a, b)| a == b).count();
                let suffix = o[prefix..]
                    .iter()
                    .rev()
                    .zip(t[prefix..].iter().rev())
                    .take_while(|(a, b)| a == b)
                    .count();
                merged.extend(o[..prefix].concat());
                markers.write(
                    &mut merged,
                    &o[prefix..o.len() - suffix].concat(),
                    &t[prefix..t.len() - suffix].concat(),
                    eol,
                );
                merged.extend(o[o.len() - suffix..].concat());
                conflicts += 1;
            }
        }
    }
    LineMerge { merged, conflicts }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn merge(base: &str, ours: &str, theirs: &str) -> (String, usize) {
        let m = merge_lines(
            base.as_bytes(),
            ours.as_bytes(),
            theirs.as_bytes(),
            &Markers::default(),
        );
        (String::from_utf8(m.merged).unwrap(), m.conflicts)
    }

    const BASE: &str = "a\nb\nc\nd\ne\n";

    #[test]
    fn one_side_changed_takes_that_side() {
        assert_eq!(
            merge(BASE, "a\nB\nc\nd\ne\n", BASE),
            ("a\nB\nc\nd\ne\n".to_string(), 0)
        );
        assert_eq!(
            merge(BASE, BASE, "a\nb\nc\nd\nE\n"),
            ("a\nb\nc\nd\nE\n".to_string(), 0)
        );
        assert_eq!(merge(BASE, BASE, BASE), (BASE.to_string(), 0));
    }

    #[test]
    fn changes_one_line_apart_merge() {
        assert_eq!(
            merge(BASE, "a\nB\nc\nd\ne\n", "a\nb\nc\nD\ne\n"),
            ("a\nB\nc\nD\ne\n".to_string(), 0)
        );
    }

    #[test]
    fn adjacent_changes_conflict_like_git() {
        let (text, conflicts) = merge(BASE, "a\nB\nc\nd\ne\n", "a\nb\nC\nd\ne\n");
        assert_eq!(conflicts, 1);
        assert_eq!(
            text,
            "a\n<<<<<<< ours\nB\nc\n=======\nb\nC\n>>>>>>> theirs\nd\ne\n"
        );
    }

    #[test]
    fn the_same_change_on_both_sides_is_taken_once() {
        assert_eq!(
            merge(BASE, "a\nX\nc\nd\ne\n", "a\nX\nc\nd\ne\n"),
            ("a\nX\nc\nd\ne\n".to_string(), 0)
        );
        assert_eq!(merge("", "new\n", "new\n"), ("new\n".to_string(), 0));
    }

    #[test]
    fn insertions_at_the_same_point_conflict() {
        let (text, conflicts) = merge(BASE, "a\nb\nours\nc\nd\ne\n", "a\nb\ntheirs\nc\nd\ne\n");
        assert_eq!(conflicts, 1);
        assert_eq!(
            text,
            "a\nb\n<<<<<<< ours\nours\n=======\ntheirs\n>>>>>>> theirs\nc\nd\ne\n"
        );
    }

    #[test]
    fn delete_against_modify_conflicts() {
        let (text, conflicts) = merge(BASE, "a\nd\ne\n", "a\nb\nC\nd\ne\n");
        assert_eq!(conflicts, 1);
        assert_eq!(
            text,
            "a\n<<<<<<< ours\n=======\nb\nC\n>>>>>>> theirs\nd\ne\n"
        );
    }

    #[test]
    fn shared_lines_are_trimmed_out_of_a_conflict() {
        let (text, conflicts) = merge("x\n", "same\nours\nend\n", "same\ntheirs\nend\n");
        assert_eq!(conflicts, 1);
        assert_eq!(
            text,
            "same\n<<<<<<< ours\nours\n=======\ntheirs\n>>>>>>> theirs\nend\n"
        );
    }

    #[test]
    fn a_missing_final_newline_does_not_glue_markers_to_text() {
        let (text, conflicts) = merge("a", "ours", "theirs");
        assert_eq!(conflicts, 1);
        assert_eq!(
            text,
            "<<<<<<< ours\nours\n=======\ntheirs\n>>>>>>> theirs\n"
        );
        assert_eq!(merge("a\nb", "a\nb", "A\nb"), ("A\nb".to_string(), 0));
    }

    #[test]
    fn markers_follow_the_line_endings_of_the_text() {
        let (text, _) = merge("a\r\n", "ours\r\n", "theirs\r\n");
        assert_eq!(
            text,
            "<<<<<<< ours\r\nours\r\n=======\r\ntheirs\r\n>>>>>>> theirs\r\n"
        );
    }

    #[test]
    fn marker_labels_and_width_are_configurable() {
        let markers = Markers {
            ours: "HEAD".into(),
            theirs: "feature".into(),
            size: 9,
        };
        let m = merge_lines(b"a\n", b"b\n", b"c\n", &markers);
        assert_eq!(
            String::from_utf8(m.merged).unwrap(),
            "<<<<<<<<< HEAD\nb\n=========\nc\n>>>>>>>>> feature\n"
        );
    }

    #[test]
    fn the_same_change_is_clean_even_when_the_diffs_line_up_differently() {
        let t = |s: &str| s.bytes().map(|b| Token(b as u32)).collect::<Vec<_>>();
        // Hand-built regions as two misaligned diffs would produce them:
        // each side is "xAyBz", cut at different points.
        let (ours, theirs) = (t("xAyBz"), t("xAyBz"));
        let region = |kind, base: Range<usize>, ours: Range<usize>, theirs: Range<usize>| Region {
            kind,
            base,
            ours,
            theirs,
        };
        let regions = vec![
            region(RegionKind::Stable, 0..1, 0..1, 0..1),
            region(RegionKind::Conflict, 1..1, 1..2, 1..3),
            region(RegionKind::Stable, 1..2, 2..3, 3..4),
            region(RegionKind::Conflict, 2..2, 3..4, 4..4),
            region(RegionKind::Stable, 2..3, 4..5, 4..5),
        ];
        let fused = fuse_equal_spans(regions, &ours, &theirs);
        let kinds: Vec<RegionKind> = fused.iter().map(|r| r.kind).collect();
        assert_eq!(
            kinds,
            [RegionKind::Stable, RegionKind::Same, RegionKind::Stable]
        );
        assert_eq!(
            (
                fused[1].base.clone(),
                fused[1].ours.clone(),
                fused[1].theirs.clone()
            ),
            (1..2, 1..4, 1..4)
        );
    }

    #[test]
    fn regions_cover_all_three_sequences() {
        let t = |s: &str| s.bytes().map(|b| Token(b as u32)).collect::<Vec<_>>();
        let (base, ours, theirs) = (t("abcdefgh"), t("abXdefh"), t("abcdYYefgh"));
        let regions = diff3(&base, &ours, &theirs, 256);
        let (mut pb, mut po, mut pt) = (0, 0, 0);
        for r in &regions {
            assert_eq!((r.base.start, r.ours.start, r.theirs.start), (pb, po, pt));
            (pb, po, pt) = (r.base.end, r.ours.end, r.theirs.end);
            if r.kind == RegionKind::Stable {
                assert_eq!(base[r.base.clone()], ours[r.ours.clone()]);
                assert_eq!(base[r.base.clone()], theirs[r.theirs.clone()]);
            }
        }
        assert_eq!((pb, po, pt), (base.len(), ours.len(), theirs.len()));
        let kinds: Vec<RegionKind> = regions.iter().map(|r| r.kind).collect();
        use RegionKind::*;
        assert_eq!(kinds, [Stable, Ours, Stable, Theirs, Stable, Ours, Stable]);
    }
}

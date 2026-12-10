//! Collision curves over a sequence of topics.
//!
//! A window is `n` consecutive topics of the mainline. It collides at a
//! granularity when two of its topics share a unit (a file, or an entity).
//! Every window position is counted, so the estimate is exact for this
//! history. The interval comes from a moving-block bootstrap over window
//! positions: neighbouring windows share topics and the history drifts, so
//! resampling single windows would make the interval far too narrow.

use std::collections::HashMap;

use serde::{Deserialize, Serialize};

use crate::util::{Rng, round6, wilson};

/// The team sizes of the experiment.
pub const TEAM_SIZES: [usize; 11] = [2, 3, 4, 6, 8, 12, 16, 24, 32, 48, 64];

/// One point of a collision curve, in the shape the model loader reads.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct Point {
    pub n: usize,
    /// Window positions counted.
    pub trials: usize,
    /// Windows in which some pair collides.
    pub collided: usize,
    pub p: f64,
    pub lo: f64,
    pub hi: f64,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
pub struct Bootstrap {
    pub reps: usize,
    pub seed: u64,
    /// Block length is `max(block_factor * n, block_min)` window positions.
    pub block_factor: usize,
    pub block_min: usize,
}

impl Default for Bootstrap {
    fn default() -> Self {
        Bootstrap {
            reps: 1000,
            seed: 20_261_210,
            block_factor: 4,
            block_min: 50,
        }
    }
}

/// Map unit names to dense ids.
#[derive(Default)]
pub struct Interner {
    ids: HashMap<String, u32>,
    pub names: Vec<String>,
}

impl Interner {
    pub fn id(&mut self, name: &str) -> u32 {
        if let Some(&id) = self.ids.get(name) {
            return id;
        }
        let id = self.names.len() as u32;
        self.ids.insert(name.to_string(), id);
        self.names.push(name.to_string());
        id
    }

    pub fn set(&mut self, names: &[String]) -> Vec<u32> {
        let mut v: Vec<u32> = names.iter().map(|n| self.id(n)).collect();
        v.sort_unstable();
        v.dedup();
        v
    }
}

/// For every window of `n` consecutive sets: does some unit occur in two of
/// them? Each set must hold distinct units.
pub fn window_overlaps(sets: &[Vec<u32>], units: usize, n: usize) -> Vec<bool> {
    if n == 0 || sets.len() < n {
        return Vec::new();
    }
    let mut count = vec![0u32; units];
    let mut shared = 0usize;
    let add = |set: &[u32], count: &mut Vec<u32>, shared: &mut usize, delta: i32| {
        for &u in set {
            let c = &mut count[u as usize];
            if delta > 0 {
                *c += 1;
                if *c == 2 {
                    *shared += 1;
                }
            } else {
                if *c == 2 {
                    *shared -= 1;
                }
                *c -= 1;
            }
        }
    };
    for set in &sets[..n] {
        add(set, &mut count, &mut shared, 1);
    }
    let mut out = Vec::with_capacity(sets.len() - n + 1);
    out.push(shared > 0);
    for s in 1..=sets.len() - n {
        add(&sets[s - 1], &mut count, &mut shared, -1);
        add(&sets[s + n - 1], &mut count, &mut shared, 1);
        out.push(shared > 0);
    }
    out
}

/// For every window of `n` consecutive flags: is any flag set?
pub fn window_any(flags: &[bool], n: usize) -> Vec<bool> {
    if n == 0 || flags.len() < n {
        return Vec::new();
    }
    let mut prefix = vec![0usize; flags.len() + 1];
    for (i, &f) in flags.iter().enumerate() {
        prefix[i + 1] = prefix[i] + usize::from(f);
    }
    (0..=flags.len() - n)
        .map(|s| prefix[s + n] > prefix[s])
        .collect()
}

/// Turn window indicators into a point with a moving-block bootstrap
/// interval (95 %, percentile).
pub fn point(n: usize, windows: &[bool], boot: &Bootstrap) -> Option<Point> {
    let trials = windows.len();
    if trials == 0 {
        return None;
    }
    let collided = windows.iter().filter(|&&w| w).count();
    let p = collided as f64 / trials as f64;
    let block = (boot.block_factor * n).max(boot.block_min).min(trials);
    let mut prefix = vec![0usize; trials + 1];
    for (i, &w) in windows.iter().enumerate() {
        prefix[i + 1] = prefix[i] + usize::from(w);
    }
    let starts = trials - block + 1;
    let blocks = trials.div_ceil(block);
    let mut rng = Rng::new(boot.seed ^ (n as u64).wrapping_mul(0x9E37_79B9));
    let mut estimates: Vec<f64> = (0..boot.reps)
        .map(|_| {
            let mut hits = 0;
            for _ in 0..blocks {
                let s = rng.below(starts);
                hits += prefix[s + block] - prefix[s];
            }
            hits as f64 / (blocks * block) as f64
        })
        .collect();
    estimates.sort_by(|a, b| a.total_cmp(b));
    let q = |x: f64| estimates[((estimates.len() - 1) as f64 * x).round() as usize];
    // The percentile interval of a resampled mean can miss the estimate by a
    // hair when it sits at 0 or 1; widen to include it.
    let (lo, hi) = (q(0.025).min(p), q(0.975).max(p));
    Some(Point {
        n,
        trials,
        collided,
        p: round6(p),
        lo: round6(lo).min(p),
        hi: round6(hi).max(p),
    })
}

pub fn set_curve(sets: &[Vec<u32>], units: usize, boot: &Bootstrap) -> Vec<Point> {
    TEAM_SIZES
        .iter()
        .filter_map(|&n| point(n, &window_overlaps(sets, units, n), boot))
        .collect()
}

pub fn flag_curve(flags: &[bool], boot: &Bootstrap) -> Vec<Point> {
    TEAM_SIZES
        .iter()
        .filter_map(|&n| point(n, &window_any(flags, n), boot))
        .collect()
}

/// Two topics drawn at random from the whole history, rather than next to
/// each other: how often do they share a unit?
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct RandomPairs {
    pub pairs: usize,
    pub overlapped: usize,
    pub p: f64,
    pub lo: f64,
    pub hi: f64,
    pub seed: u64,
}

pub fn random_pairs(sets: &[Vec<u32>], pairs: usize, seed: u64) -> Option<RandomPairs> {
    if sets.len() < 2 {
        return None;
    }
    let mut rng = Rng::new(seed);
    let mut overlapped = 0;
    for _ in 0..pairs {
        let i = rng.below(sets.len());
        let mut j = rng.below(sets.len() - 1);
        if j >= i {
            j += 1;
        }
        if intersects(&sets[i], &sets[j]) {
            overlapped += 1;
        }
    }
    let (lo, hi) = wilson(overlapped, pairs);
    Some(RandomPairs {
        pairs,
        overlapped,
        p: round6(overlapped as f64 / pairs as f64),
        lo: round6(lo),
        hi: round6(hi),
        seed,
    })
}

/// Sorted, deduplicated slices.
pub fn intersects(a: &[u32], b: &[u32]) -> bool {
    let (mut i, mut j) = (0, 0);
    while i < a.len() && j < b.len() {
        match a[i].cmp(&b[j]) {
            std::cmp::Ordering::Less => i += 1,
            std::cmp::Ordering::Greater => j += 1,
            std::cmp::Ordering::Equal => return true,
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    fn brute(sets: &[Vec<u32>], n: usize) -> Vec<bool> {
        (0..=sets.len() - n)
            .map(|s| {
                let w = &sets[s..s + n];
                (0..n).any(|a| (a + 1..n).any(|b| intersects(&w[a], &w[b])))
            })
            .collect()
    }

    #[test]
    fn sliding_windows_match_brute_force() {
        let mut rng = Rng::new(3);
        let sets: Vec<Vec<u32>> = (0..300)
            .map(|_| {
                let mut v: Vec<u32> = (0..1 + rng.below(4))
                    .map(|_| rng.below(60) as u32)
                    .collect();
                v.sort_unstable();
                v.dedup();
                v
            })
            .collect();
        for n in [1, 2, 3, 5, 8, 17] {
            assert_eq!(window_overlaps(&sets, 60, n), brute(&sets, n), "n={n}");
        }
    }

    #[test]
    fn disjoint_topics_never_collide() {
        let sets: Vec<Vec<u32>> = (0..100).map(|i| vec![i]).collect();
        assert!(window_overlaps(&sets, 100, 10).iter().all(|&w| !w));
        let same: Vec<Vec<u32>> = (0..100).map(|_| vec![7]).collect();
        assert!(window_overlaps(&same, 100, 2).iter().all(|&w| w));
    }

    #[test]
    fn any_flag_windows() {
        let flags = [false, false, true, false, false, false];
        assert_eq!(window_any(&flags, 2), vec![false, true, true, false, false]);
        assert_eq!(window_any(&flags, 7), Vec::<bool>::new());
    }

    #[test]
    fn bootstrap_interval_contains_estimate_and_is_reproducible() {
        let mut rng = Rng::new(9);
        let w: Vec<bool> = (0..5000).map(|_| rng.below(10) < 3).collect();
        let boot = Bootstrap::default();
        let a = point(4, &w, &boot).unwrap();
        let b = point(4, &w, &boot).unwrap();
        assert_eq!(a, b);
        assert!(a.lo <= a.p && a.p <= a.hi);
        assert!((a.p - 0.3).abs() < 0.03);
        assert!(a.hi - a.lo < 0.1 && a.hi > a.lo);
        let all = point(2, &vec![true; 100], &boot).unwrap();
        assert_eq!((all.lo, all.p, all.hi), (1.0, 1.0, 1.0));
    }

    #[test]
    fn random_pairs_are_seeded() {
        let sets: Vec<Vec<u32>> = (0..50).map(|i| vec![i % 5]).collect();
        let a = random_pairs(&sets, 10_000, 1).unwrap();
        assert_eq!(
            a.overlapped,
            random_pairs(&sets, 10_000, 1).unwrap().overlapped
        );
        // Same residue mod 5: 9 of the other 49 topics.
        assert!((a.p - 9.0 / 49.0).abs() < 0.02, "{}", a.p);
    }

    #[test]
    fn interner_dedups() {
        let mut i = Interner::default();
        let s = i.set(&["b".into(), "a".into(), "b".into()]);
        assert_eq!(s.len(), 2);
        assert_eq!(i.names.len(), 2);
    }
}

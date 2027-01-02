//! The core of Dibs: the entity index, footprints and the entity merge.
//!
//! See `docs/PROTOCOL.md` in the repository for the contract this crate
//! implements. Everything here is a pure function of its arguments. There is
//! no global state and parsers are created per call, so every function can be
//! called from many threads at once.

pub mod diff3;
pub mod entity;
pub mod footprint;
pub mod git;
pub mod hash;
pub mod index;
pub mod lang;
pub mod merge;
pub mod tree;

pub use diff3::{LineMerge, Markers, merge_lines};
pub use entity::{Entity, EntityKind, entity_id, file_entity_id, split_entity_id};
pub use footprint::{Change, FootprintEntry, TreeFootprint, footprint_between, footprint_of_files};
pub use git::{GitError, Repo};
pub use index::{Chunk, Edge, FileIndex, ParseReport, coupling_edges, index_file, resolve_refs};
pub use lang::Language;
pub use merge::{Conflict, MergeOptions, MergeOutcome, MergeStats, merge_files};
pub use tree::index_tree;

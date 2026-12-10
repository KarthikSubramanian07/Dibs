//! The entity record: the unit of ownership in the protocol (section 2).

use serde::{Deserialize, Serialize};

/// What sort of named unit an entity is. The lowercase name is the `<kind>`
/// part of an entity id.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum EntityKind {
    /// A function definition.
    Fn,
    /// A struct, union, enum, typedef, interface or type alias.
    Type,
    /// A preprocessor or language macro.
    Macro,
    /// A file-level variable or constant.
    Var,
    /// A class, or another container whose members are entities themselves.
    Class,
    /// A function that belongs to a container. Its name is `Container.name`.
    Method,
    /// A declaration without a body, such as a C prototype.
    Decl,
    /// The whole-file entity `<path>#file:*`.
    File,
}

impl EntityKind {
    /// The spelling used in entity ids.
    pub fn as_str(self) -> &'static str {
        match self {
            EntityKind::Fn => "fn",
            EntityKind::Type => "type",
            EntityKind::Macro => "macro",
            EntityKind::Var => "var",
            EntityKind::Class => "class",
            EntityKind::Method => "method",
            EntityKind::Decl => "decl",
            EntityKind::File => "file",
        }
    }
}

/// One entity of one file, as defined in PROTOCOL.md section 2.
///
/// The byte and line span covers the entity together with the comment block
/// directly above it, so a change to that comment is a change to the entity.
/// Lines are 1-based and inclusive. `end_byte` is exclusive.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Entity {
    /// `<path>#<kind>:<name>`, with a `~2`, `~3` suffix for repeats.
    pub id: String,
    /// Repository-relative path of the file.
    pub path: String,
    /// The kind of entity.
    pub kind: EntityKind,
    /// The name, qualified by the container for members.
    pub name: String,
    /// First line of the entity, 1-based.
    pub start_line: u32,
    /// Last line of the entity, inclusive.
    pub end_line: u32,
    /// First byte of the entity.
    pub start_byte: usize,
    /// One past the last byte of the entity.
    pub end_byte: usize,
    /// Hash of the declaration. A change here is a `sig` change.
    pub sig_hash: String,
    /// Hash of the entity text. For containers and the file entity this is
    /// the text that belongs to no nested entity, without blank lines, so
    /// that a change to a member is not also a change to its container.
    pub body_hash: String,
    /// Names of other entities in the same index run that this one uses.
    pub refs: Vec<String>,
}

/// Build an entity id from its parts.
pub fn entity_id(path: &str, kind: EntityKind, name: &str) -> String {
    format!("{path}#{}:{name}", kind.as_str())
}

/// The id of the whole-file entity of `path`.
pub fn file_entity_id(path: &str) -> String {
    entity_id(path, EntityKind::File, "*")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids_follow_the_protocol_examples() {
        assert_eq!(
            entity_id("xdiff/xdiffi.c", EntityKind::Fn, "xdl_recs_cmp"),
            "xdiff/xdiffi.c#fn:xdl_recs_cmp"
        );
        assert_eq!(
            entity_id("xdiff/xmacros.h", EntityKind::Macro, "XDL_MIN"),
            "xdiff/xmacros.h#macro:XDL_MIN"
        );
        assert_eq!(file_entity_id("a/b.txt"), "a/b.txt#file:*");
    }

    #[test]
    fn kinds_serialize_as_lowercase_words() {
        let json = serde_json::to_string(&EntityKind::Method).unwrap();
        assert_eq!(json, "\"method\"");
    }
}

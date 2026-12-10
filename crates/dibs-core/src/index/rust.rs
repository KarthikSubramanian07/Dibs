//! Entities in Rust.
//!
//! Items at file level, and one level of members inside `impl` blocks and
//! inline modules. An inherent `impl Foo` is the container `Foo`. A trait
//! implementation `impl Display for Foo` is the container `Foo.Display`, so
//! its `fmt` is `Foo.Display.fmt` and does not collide with an inherent
//! `Foo.fmt`. Doc comments and attributes above an item belong to it.

use tree_sitter::Node;

use super::util::{field_text, never, qualify, text};
use super::{Found, Spec, Visit};
use crate::entity::EntityKind;

pub(crate) static SPEC: Spec = Spec {
    classify,
    leading: |kind| matches!(kind, "line_comment" | "block_comment" | "attribute_item"),
    comment: |kind| matches!(kind, "line_comment" | "block_comment"),
    reference: |kind| matches!(kind, "identifier" | "type_identifier"),
    raw_text: never,
    indent_scoped: false,
};

fn classify<'t>(node: Node<'t>, src: &[u8], container: Option<&str>) -> Visit<'t> {
    let entity = |kind, name: String, sig_end, members| {
        Visit::Entity(Found {
            kind,
            name: qualify(container, &name),
            sig_end,
            end: node.end_byte(),
            members,
        })
    };
    let body = node.child_by_field_name("body");
    let name = field_text(node, "name", src);
    match (node.kind(), name) {
        ("function_item", Some(name)) => {
            let kind = if container.is_some() {
                EntityKind::Method
            } else {
                EntityKind::Fn
            };
            entity(kind, name, body.map(|b| b.start_byte()), None)
        }
        ("function_signature_item", Some(name)) => entity(EntityKind::Decl, name, None, None),
        ("struct_item" | "enum_item" | "union_item" | "type_item" | "trait_item", Some(name)) => {
            entity(EntityKind::Type, name, None, None)
        }
        ("const_item" | "static_item", Some(name)) => entity(EntityKind::Var, name, None, None),
        ("macro_definition", Some(name)) => entity(EntityKind::Macro, name, None, None),
        ("mod_item", Some(name)) if body.is_some() => {
            entity(EntityKind::Class, name, body.map(|b| b.start_byte()), body)
        }
        ("impl_item", _) => {
            let Some(target) = node.child_by_field_name("type").map(|t| type_name(t, src)) else {
                return Visit::Skip;
            };
            let name = match node.child_by_field_name("trait") {
                Some(tr) => format!("{target}.{}", type_name(tr, src)),
                None => target,
            };
            entity(EntityKind::Class, name, body.map(|b| b.start_byte()), body)
        }
        _ => Visit::Skip,
    }
}

/// The bare name of a type: `Bar` for `Bar<T>`, `Display` for `fmt::Display`.
fn type_name(node: Node<'_>, src: &[u8]) -> String {
    match node.kind() {
        "generic_type" | "reference_type" => match node.child_by_field_name("type") {
            Some(inner) => type_name(inner, src),
            None => text(node, src),
        },
        "scoped_type_identifier" | "scoped_identifier" => match node.child_by_field_name("name") {
            Some(inner) => type_name(inner, src),
            None => text(node, src),
        },
        _ => text(node, src),
    }
}

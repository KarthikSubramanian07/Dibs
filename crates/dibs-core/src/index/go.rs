//! Entities in Go.
//!
//! The file level of a Go file is flat. A method is named by its receiver
//! type: `func (t *T) Close()` is `T.Close`. A grouped declaration
//! (`const ( ... )`, `type ( ... )`) is one entity, named by its first name.

use tree_sitter::Node;

use super::util::{field_text, never, text};
use super::{Found, Spec, Visit, for_each_node};
use crate::entity::EntityKind;

pub(crate) static SPEC: Spec = Spec {
    classify,
    leading: |kind| kind == "comment",
    comment: |kind| kind == "comment",
    reference: |kind| matches!(kind, "identifier" | "type_identifier"),
    raw_text: never,
    indent_scoped: false,
};

fn classify<'t>(node: Node<'t>, src: &[u8], _container: Option<&str>) -> Visit<'t> {
    let leaf = |kind, name, sig_end| {
        Visit::Entity(Found {
            kind,
            name,
            sig_end,
            end: node.end_byte(),
            members: None,
        })
    };
    let sig_end = node.child_by_field_name("body").map(|b| b.start_byte());
    match node.kind() {
        "function_declaration" => match field_text(node, "name", src) {
            Some(name) => leaf(EntityKind::Fn, name, sig_end),
            None => Visit::Skip,
        },
        "method_declaration" => {
            let Some(name) = field_text(node, "name", src) else {
                return Visit::Skip;
            };
            let receiver = node.child_by_field_name("receiver").and_then(|r| {
                let mut found = None;
                for_each_node(r, |n| {
                    if found.is_none() && n.kind() == "type_identifier" {
                        found = Some(text(n, src));
                    }
                    found.is_none()
                });
                found
            });
            match receiver {
                Some(receiver) => leaf(EntityKind::Method, format!("{receiver}.{name}"), sig_end),
                None => leaf(EntityKind::Fn, name, sig_end),
            }
        }
        "type_declaration" => first_spec_name(node, src)
            .map_or(Visit::Skip, |name| leaf(EntityKind::Type, name, None)),
        "const_declaration" | "var_declaration" => {
            first_spec_name(node, src).map_or(Visit::Skip, |name| leaf(EntityKind::Var, name, None))
        }
        _ => Visit::Skip,
    }
}

/// The first name declared by a `const`, `var` or `type` declaration.
fn first_spec_name(node: Node<'_>, src: &[u8]) -> Option<String> {
    let mut found = None;
    for_each_node(node, |n| {
        if found.is_none() && n.id() != node.id() {
            found = field_text(n, "name", src);
        }
        found.is_none()
    });
    found
}

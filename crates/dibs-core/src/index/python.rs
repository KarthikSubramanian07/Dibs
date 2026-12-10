//! Entities in Python.
//!
//! Functions, classes and simple assignments at module level, and the same
//! one level down inside a class. Decorators are part of the entity. Code
//! under a module-level `if` or `try` is not indexed and stays in the gaps.

use tree_sitter::Node;

use super::util::{field_text, never, qualify, text};
use super::{Found, Spec, Visit};
use crate::entity::EntityKind;

pub(crate) static SPEC: Spec = Spec {
    classify,
    leading: |kind| kind == "comment",
    comment: |kind| kind == "comment",
    reference: |kind| kind == "identifier",
    raw_text: never,
    // A method and a function that follows its class differ only by
    // indentation, so two additions at one position can be told apart only
    // by their column.
    indent_scoped: true,
};

fn classify<'t>(node: Node<'t>, src: &[u8], container: Option<&str>) -> Visit<'t> {
    let decorated = node.kind() == "decorated_definition";
    let inner = if decorated {
        match node.child_by_field_name("definition") {
            Some(inner) => inner,
            None => return Visit::Skip,
        }
    } else {
        node
    };
    let sig_end = inner.child_by_field_name("body").map(|b| b.start_byte());
    match inner.kind() {
        "function_definition" => {
            let Some(name) = field_text(inner, "name", src) else {
                return Visit::Skip;
            };
            let kind = if container.is_some() {
                EntityKind::Method
            } else {
                EntityKind::Fn
            };
            Visit::Entity(Found {
                kind,
                name: qualify(container, &name),
                sig_end,
                end: node.end_byte(),
                members: None,
            })
        }
        "class_definition" => {
            let Some(name) = field_text(inner, "name", src) else {
                return Visit::Skip;
            };
            // A class inside a class is one entity as a whole. One level of
            // members is where the parallel work happens.
            let members = if container.is_none() {
                inner.child_by_field_name("body")
            } else {
                None
            };
            Visit::Entity(Found {
                kind: EntityKind::Class,
                name: qualify(container, &name),
                sig_end,
                end: node.end_byte(),
                members,
            })
        }
        "expression_statement" if !decorated => {
            let target = node
                .child(0)
                .filter(|c| c.kind() == "assignment")
                .and_then(|a| a.child_by_field_name("left"))
                .filter(|l| l.kind() == "identifier");
            match target {
                Some(target) => Visit::Entity(Found {
                    kind: EntityKind::Var,
                    name: qualify(container, &text(target, src)),
                    sig_end: None,
                    end: node.end_byte(),
                    members: None,
                }),
                None => Visit::Skip,
            }
        }
        _ => Visit::Skip,
    }
}

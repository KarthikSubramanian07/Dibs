//! Entities in JavaScript and TypeScript (one module for both grammars).
//!
//! Declarations at module level, looked at through `export`, and one level
//! of members inside classes. A `const` bound to a function is a function.

use tree_sitter::Node;

use super::util::{field_text, never, qualify};
use super::{Found, Spec, Visit};
use crate::entity::EntityKind;

pub(crate) static SPEC: Spec = Spec {
    classify,
    leading: |kind| kind == "comment",
    comment: |kind| kind == "comment",
    reference: |kind| matches!(kind, "identifier" | "type_identifier"),
    raw_text: never,
    indent_scoped: false,
};

fn classify<'t>(node: Node<'t>, src: &[u8], container: Option<&str>) -> Visit<'t> {
    let inner = match node.kind() {
        "export_statement" => match node.child_by_field_name("declaration") {
            Some(inner) => inner,
            None => return Visit::Skip,
        },
        // `declare function f(): void;`
        "ambient_declaration" => return Visit::Descend,
        _ => node,
    };
    let entity = |kind, name: String, sig_end, members| {
        Visit::Entity(Found {
            kind,
            name: qualify(container, &name),
            sig_end,
            end: node.end_byte(),
            members,
        })
    };
    let body = inner.child_by_field_name("body");
    let sig_end = body.map(|b| b.start_byte());
    let name = field_text(inner, "name", src);
    match (inner.kind(), name) {
        (
            "function_declaration" | "generator_function_declaration" | "function_signature",
            Some(name),
        ) => entity(EntityKind::Fn, name, sig_end, None),
        ("class_declaration" | "abstract_class_declaration", Some(name)) => {
            // Classes do not nest as containers: `container` is only ever a
            // class, and a class inside a class body is not a declaration.
            entity(EntityKind::Class, name, sig_end, body)
        }
        ("method_definition" | "method_signature" | "abstract_method_signature", Some(name))
            if container.is_some() =>
        {
            entity(EntityKind::Method, name, sig_end, None)
        }
        ("field_definition" | "public_field_definition", _) if container.is_some() => {
            match field_text(inner, "name", src).or_else(|| field_text(inner, "property", src)) {
                Some(name) => entity(EntityKind::Var, name, None, None),
                None => Visit::Skip,
            }
        }
        ("interface_declaration" | "type_alias_declaration" | "enum_declaration", Some(name)) => {
            entity(EntityKind::Type, name, None, None)
        }
        ("lexical_declaration" | "variable_declaration", _) => {
            // `const a = 1, b = 2;` is one statement and so one entity,
            // named by the first binding.
            let mut cursor = inner.walk();
            let Some(first) = inner
                .named_children(&mut cursor)
                .find(|c| c.kind() == "variable_declarator")
            else {
                return Visit::Skip;
            };
            let Some(binding) = first
                .child_by_field_name("name")
                .filter(|n| n.kind() == "identifier")
            else {
                return Visit::Skip;
            };
            let value = first.child_by_field_name("value");
            let is_function = value.is_some_and(|v| {
                matches!(
                    v.kind(),
                    "arrow_function" | "function_expression" | "generator_function"
                )
            });
            let name = String::from_utf8_lossy(&src[binding.byte_range()]).into_owned();
            if is_function {
                let sig_end = value
                    .and_then(|v| v.child_by_field_name("body"))
                    .map(|b| b.start_byte());
                entity(EntityKind::Fn, name, sig_end, None)
            } else {
                entity(EntityKind::Var, name, None, None)
            }
        }
        _ => Visit::Skip,
    }
}

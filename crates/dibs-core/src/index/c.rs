//! Entities in C.
//!
//! The file level of a C file is flat: functions, types, macros, variables
//! and prototypes. Preprocessor conditionals and `extern "C"` blocks are
//! looked through, so an entity inside `#ifdef` is found, and the directive
//! lines themselves stay in the gaps.

use tree_sitter::Node;

use super::util::{field_text, text};
use super::{Found, Spec, Visit};
use crate::entity::EntityKind;

pub(crate) static SPEC: Spec = Spec {
    classify,
    leading: |kind| kind == "comment",
    comment: |kind| kind == "comment",
    reference: |kind| matches!(kind, "identifier" | "type_identifier"),
    // The replacement text of a macro is not parsed by the grammar.
    raw_text: |kind| kind == "preproc_arg",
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
    match node.kind() {
        "function_definition" => {
            let Some(name) = node
                .child_by_field_name("declarator")
                .and_then(declared_name)
            else {
                return Visit::Skip;
            };
            // Everything before the body: storage class, return type, the
            // declarator, and for old-style definitions the parameter
            // declarations.
            let sig_end = node.child_by_field_name("body").map(|b| b.start_byte());
            leaf(EntityKind::Fn, text(name.node, src), sig_end)
        }
        "declaration" => {
            // `int a, *b;` declares several names in one statement. The
            // statement is one chunk, so it is one entity, named by the
            // first declarator.
            let Some(name) = node
                .child_by_field_name("declarator")
                .and_then(declared_name)
            else {
                return Visit::Skip;
            };
            let kind = if name.is_function {
                EntityKind::Decl
            } else {
                EntityKind::Var
            };
            leaf(kind, text(name.node, src), None)
        }
        "type_definition" => {
            match node
                .child_by_field_name("declarator")
                .and_then(declared_name)
            {
                Some(name) => leaf(EntityKind::Type, text(name.node, src), None),
                None => Visit::Skip,
            }
        }
        "struct_specifier" | "union_specifier" | "enum_specifier" => {
            // At file level this is `struct x { ... };` or `struct x;`. The
            // semicolon is a sibling token, and belongs to the entity.
            let Some(name) = field_text(node, "name", src) else {
                return Visit::Skip;
            };
            let kind = if node.child_by_field_name("body").is_some() {
                EntityKind::Type
            } else {
                EntityKind::Decl
            };
            let end = match node.next_sibling() {
                Some(next) if next.kind() == ";" => next.end_byte(),
                _ => node.end_byte(),
            };
            Visit::Entity(Found {
                kind,
                name,
                sig_end: None,
                end,
                members: None,
            })
        }
        "preproc_def" | "preproc_function_def" => match field_text(node, "name", src) {
            Some(name) => leaf(EntityKind::Macro, name, None),
            None => Visit::Skip,
        },
        "preproc_if"
        | "preproc_ifdef"
        | "preproc_else"
        | "preproc_elif"
        | "preproc_elifdef"
        | "linkage_specification"
        | "declaration_list" => Visit::Descend,
        _ => Visit::Skip,
    }
}

/// The name a declarator declares, and whether it declares a function.
struct Declared<'t> {
    node: Node<'t>,
    is_function: bool,
}

/// Follow a declarator down to its name.
///
/// `*f(int)` is a pointer declarator around a function declarator around
/// the name: a function that returns a pointer. `(*f)(int)` is a function
/// declarator around a parenthesized pointer around the name: a pointer to
/// a function, which is a variable. The rule is that the name declares a
/// function when the function declarator sits directly on the name.
fn declared_name(mut node: Node<'_>) -> Option<Declared<'_>> {
    let mut is_function = false;
    loop {
        match node.kind() {
            "identifier" | "type_identifier" | "field_identifier" | "primitive_type" => {
                return Some(Declared { node, is_function });
            }
            "function_declarator" => {
                let inner = node.child_by_field_name("declarator")?;
                if let Some(name) = macro_wrapped_name(inner) {
                    return Some(Declared {
                        node: name,
                        is_function: true,
                    });
                }
                is_function =
                    matches!(strip_parens(inner).kind(), "identifier" | "type_identifier");
                node = inner;
            }
            "parenthesized_declarator" | "attributed_declarator" => {
                let mut cursor = node.walk();
                node = node
                    .named_children(&mut cursor)
                    .find(|n| n.kind() != "comment" && !n.kind().contains("attribute"))?;
            }
            _ => node = node.child_by_field_name("declarator")?,
        }
    }
}

/// `int API(name)(int a);` is a function declarator whose declarator is a
/// call of a macro on the name. C has no function that returns a function,
/// so this shape only comes from a macro that wraps the name (Redis declares
/// its whole module API this way). The name is the one argument, not the
/// macro: otherwise every such declaration is called `API`, told apart only
/// by its position, and an insertion renumbers all that follow.
fn macro_wrapped_name(node: Node<'_>) -> Option<Node<'_>> {
    if node.kind() != "function_declarator"
        || node.child_by_field_name("declarator")?.kind() != "identifier"
    {
        return None;
    }
    let params = node.child_by_field_name("parameters")?;
    let mut cursor = params.walk();
    let args: Vec<Node<'_>> = params
        .named_children(&mut cursor)
        .filter(|n| n.kind() != "comment")
        .collect();
    let [arg] = args.as_slice() else {
        return None;
    };
    let mut cursor = arg.walk();
    let parts: Vec<Node<'_>> = arg.named_children(&mut cursor).collect();
    match (arg.kind(), parts.as_slice()) {
        ("parameter_declaration", [name]) if name.kind() == "type_identifier" => Some(*name),
        ("identifier" | "type_identifier", []) => Some(*arg),
        _ => None,
    }
}

fn strip_parens(mut node: Node<'_>) -> Node<'_> {
    while node.kind() == "parenthesized_declarator" {
        let mut cursor = node.walk();
        let Some(inner) = node.named_children(&mut cursor).next() else {
            break;
        };
        node = inner;
    }
    node
}

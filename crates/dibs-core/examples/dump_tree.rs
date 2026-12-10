//! Print the tree-sitter syntax tree for a file, down to a given depth.
//!
//! Usage: cargo run -p dibs-core --example dump_tree -- FILE [DEPTH] [LANG]
use std::env;
use std::fs;

fn main() {
    let args: Vec<String> = env::args().collect();
    let src = fs::read(&args[1]).expect("read file");
    let depth: usize = args.get(2).and_then(|d| d.parse().ok()).unwrap_or(3);
    let lang = args.get(3).map(String::as_str).unwrap_or("c");
    let language: tree_sitter::Language = match lang {
        "c" => tree_sitter_c::LANGUAGE.into(),
        "python" => tree_sitter_python::LANGUAGE.into(),
        "rust" => tree_sitter_rust::LANGUAGE.into(),
        "go" => tree_sitter_go::LANGUAGE.into(),
        "js" => tree_sitter_javascript::LANGUAGE.into(),
        "ts" => tree_sitter_typescript::LANGUAGE_TYPESCRIPT.into(),
        "tsx" => tree_sitter_typescript::LANGUAGE_TSX.into(),
        other => panic!("unknown language {other}"),
    };
    let mut parser = tree_sitter::Parser::new();
    parser.set_language(&language).expect("grammar loads");
    let tree = parser.parse(&src, None).expect("parse");
    let mut cursor = tree.walk();
    walk(&mut cursor, &src, 0, depth);
}

fn walk(cursor: &mut tree_sitter::TreeCursor, src: &[u8], level: usize, max: usize) {
    let node = cursor.node();
    let field = cursor
        .field_name()
        .map(|f| format!("{f}: "))
        .unwrap_or_default();
    let text = String::from_utf8_lossy(&src[node.byte_range()]);
    let first = text.lines().next().unwrap_or("");
    let short: String = first.chars().take(50).collect();
    println!(
        "{}{}{}{} [{}:{}-{}:{}] {:?}",
        "  ".repeat(level),
        field,
        node.kind(),
        if node.is_error() || node.is_missing() {
            " !!"
        } else if node.has_error() {
            " !"
        } else {
            ""
        },
        node.start_position().row + 1,
        node.start_position().column,
        node.end_position().row + 1,
        node.end_position().column,
        short
    );
    if level < max && cursor.goto_first_child() {
        loop {
            walk(cursor, src, level + 1, max);
            if !cursor.goto_next_sibling() {
                break;
            }
        }
        cursor.goto_parent();
    }
}

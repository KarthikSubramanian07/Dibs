//! List the entities and chunks of files, one line each.
//!
//! Usage: cargo run -p dibs-core --example entities -- FILE...
use std::env;
use std::fs;

fn main() {
    for path in env::args().skip(1) {
        let src = fs::read(&path).expect("read file");
        let index = dibs_core::index_file(&path, &src);
        println!(
            "{path}: {} entities, {} chunks, {} error nodes, {} structural",
            index.entities.len() - 1,
            index.chunks.len(),
            index.parse.error_nodes,
            index.parse.structural_errors
        );
        for e in &index.entities {
            println!("  {:>5}-{:<5} {}", e.start_line, e.end_line, e.id);
        }
    }
}

//! `dibs locate --path P --line N`

use std::process::ExitCode;

use anyhow::{Context, bail};
use dibs_core::{Entity, index_file};
use serde::Serialize;

use crate::{output, paths};

#[derive(clap::Args)]
pub struct Args {
    /// A file in the working tree.
    #[arg(long)]
    path: String,
    /// A line number, starting at 1.
    #[arg(long)]
    line: u32,
}

#[derive(Serialize)]
struct Document {
    /// Repository-relative path, or the path as typed outside a repository.
    path: String,
    line: u32,
    /// The innermost entity that contains the line. The whole-file entity
    /// when the line is outside every named entity.
    entity: Entity,
}

pub fn run(args: Args, json: bool) -> anyhow::Result<ExitCode> {
    let content =
        std::fs::read(&args.path).with_context(|| format!("cannot read {}", args.path))?;
    let path = match paths::repo_here() {
        Some(repo) => paths::in_repo(&repo, &args.path)?,
        None => args.path.clone(),
    };
    let index = index_file(&path, &content);
    let lines = index.file_entity().end_line;
    if args.line == 0 || args.line > lines {
        bail!("{} has lines 1 to {lines}, not {}", args.path, args.line);
    }
    let document = Document {
        entity: index.locate(args.line).clone(),
        path,
        line: args.line,
    };
    output::emit(json, &document, |out| {
        let e = &document.entity;
        writeln!(out, "{}\t{}-{}", e.id, e.start_line, e.end_line)
    })?;
    Ok(ExitCode::SUCCESS)
}

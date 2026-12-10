//! `dibs index [PATH...] [--rev REV]`

use std::process::ExitCode;

use anyhow::{Context, bail};
use dibs_core::{Edge, Entity, FileIndex, coupling_edges, index_file, index_tree, resolve_refs};
use serde::Serialize;

use crate::{output, paths};

/// Threads used for reading and parsing.
const WORKERS: usize = 4;

#[derive(clap::Args)]
pub struct Args {
    /// Files or directories. The whole repository when none is given.
    paths: Vec<String>,
    /// Index the tree of this commit instead of the working tree.
    #[arg(long)]
    rev: Option<String>,
}

#[derive(Serialize)]
struct Document {
    /// The commit that was indexed, or null for the working tree.
    rev: Option<String>,
    files: Vec<FileSummary>,
    /// Every entity, file by file in path order, the file entity first.
    entities: Vec<Entity>,
    /// The coupling graph: `from` uses `to`.
    edges: Vec<Edge>,
}

#[derive(Serialize)]
struct FileSummary {
    path: String,
    /// The grammar that was used, or null when the file only has its
    /// whole-file entity.
    language: Option<&'static str>,
    /// Named entities, not counting the whole-file entity.
    entities: usize,
    /// Syntax errors anywhere in the file.
    error_nodes: usize,
    /// Syntax errors outside every entity. Above zero, merges of this file
    /// fall back to lines.
    structural_errors: usize,
}

pub fn run(args: Args, json: bool) -> anyhow::Result<ExitCode> {
    let (rev, indexes) = match paths::repo_here() {
        Some(repo) => {
            let pathspecs = args
                .paths
                .iter()
                .map(|p| paths::in_repo(&repo, p))
                .collect::<anyhow::Result<Vec<_>>>()?;
            // The top of the repository as a path means everything.
            let mut pathspecs: Vec<String> =
                pathspecs.into_iter().filter(|p| !p.is_empty()).collect();
            // `git ls-tree ... --end-of-options REV --` reads the `--` as a
            // pathspec (seen with Git 2.54), so an empty list of pathspecs
            // lists nothing. Name the whole tree explicitly.
            if pathspecs.is_empty() && args.rev.is_some() {
                pathspecs.push(":(top)".to_string());
            }
            let rev = args.rev.as_deref().map(|r| repo.resolve(r)).transpose()?;
            let indexes = index_tree(&repo, rev.as_deref(), &pathspecs, WORKERS)?;
            if indexes.is_empty() && !args.paths.is_empty() {
                bail!("no files under {}", args.paths.join(", "));
            }
            (rev, indexes)
        }
        None => (None, outside_a_repository(&args)?),
    };

    let document = Document {
        rev,
        files: indexes.iter().map(summary).collect(),
        edges: coupling_edges(&indexes),
        entities: indexes.into_iter().flat_map(|i| i.entities).collect(),
    };
    output::emit(json, &document, |out| {
        for e in &document.entities {
            writeln!(out, "{}\t{}-{}", e.id, e.start_line, e.end_line)?;
        }
        for edge in &document.edges {
            writeln!(out, "{} -> {}", edge.from, edge.to)?;
        }
        Ok(())
    })?;
    Ok(ExitCode::SUCCESS)
}

/// Without a repository there is no tree to list and no commit to read:
/// index the named files as they are, with ids from the paths as typed.
fn outside_a_repository(args: &Args) -> anyhow::Result<Vec<FileIndex>> {
    if args.rev.is_some() {
        bail!("--rev needs a Git repository");
    }
    if args.paths.is_empty() {
        bail!("not in a Git repository: name the files to index");
    }
    let mut indexes = Vec::new();
    for path in &args.paths {
        let content = std::fs::read(path).with_context(|| format!("cannot read {path}"))?;
        indexes.push(index_file(path, &content));
    }
    resolve_refs(&mut indexes);
    Ok(indexes)
}

fn summary(index: &FileIndex) -> FileSummary {
    FileSummary {
        path: index.path.clone(),
        language: index.language.map(|l| l.name()),
        entities: index.entities.len() - 1,
        error_nodes: index.parse.error_nodes,
        structural_errors: index.parse.structural_errors,
    }
}

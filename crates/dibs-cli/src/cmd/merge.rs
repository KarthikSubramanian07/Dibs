//! `dibs merge BASE OURS THEIRS [--path P] [-o OUT]` and
//! `dibs merge-driver %O %A %B %P`.
//!
//! # Using the merge driver
//!
//! Git runs a merge driver for the files that `.gitattributes` assigns to
//! it. In the repository, or in `.git/info/attributes` to keep it local:
//!
//! ```text
//! *.c merge=dibs
//! *.h merge=dibs
//! *.py merge=dibs
//! ```
//!
//! And once per clone (or with `--global`):
//!
//! ```text
//! git config merge.dibs.name "Dibs entity merge"
//! git config merge.dibs.driver "dibs merge-driver %O %A %B %P"
//! ```
//!
//! Git passes the base version as `%O`, the current branch's version as
//! `%A`, the other branch's version as `%B`, all three as temporary files,
//! and the path of the file in the repository as `%P`. The driver writes
//! the result over `%A` and exits 0 when the merge is clean. It exits 1
//! when it left conflict markers, and Git then records the conflict as it
//! does for its own merges. A file without a grammar gets a plain line
//! merge, so the attribute can also be set for `*`. In a binary file lines
//! mean nothing: the driver keeps `%A` and reports a conflict, as Git does.

use std::process::ExitCode;

use anyhow::{Context, bail};
use dibs_core::{Conflict, MergeOptions, MergeOutcome, MergeStats, file_entity_id, merge_files};
use serde::Serialize;

use crate::output;

#[derive(clap::Args)]
pub struct Args {
    /// The common ancestor.
    base: String,
    /// Our version.
    ours: String,
    /// Their version.
    theirs: String,
    /// The path of the file in the repository. It picks the grammar and
    /// appears in entity ids. The name of OURS when left out.
    #[arg(long)]
    path: Option<String>,
    /// Write the result here instead of standard output.
    #[arg(short, long)]
    output: Option<String>,
    /// Report what the entity merge itself decides: do not replace a
    /// conflict by a plain line merge of the whole file that happens to be
    /// clean.
    #[arg(long)]
    no_line_rescue: bool,
}

#[derive(clap::Args)]
pub struct DriverArgs {
    /// %O: the common ancestor.
    base: String,
    /// %A: our version. The result is written over it.
    ours: String,
    /// %B: their version.
    theirs: String,
    /// %P: the path of the file in the repository.
    path: String,
}

#[derive(Serialize)]
struct Document {
    path: String,
    clean: bool,
    conflicts: Vec<Conflict>,
    stats: MergeStats,
    /// Where the result was written, or null when it is in `merged`.
    output: Option<String>,
    /// The merged text, when no output file was given.
    merged: Option<String>,
}

fn read(path: &str) -> anyhow::Result<Vec<u8>> {
    std::fs::read(path).with_context(|| format!("cannot read {path}"))
}

fn exit_code(outcome: &MergeOutcome) -> ExitCode {
    if outcome.clean {
        ExitCode::SUCCESS
    } else {
        ExitCode::from(1)
    }
}

fn report_conflicts(outcome: &MergeOutcome) {
    for conflict in &outcome.conflicts {
        eprintln!("conflict: {}: {}", conflict.entity, conflict.reason);
    }
}

pub fn run(args: Args, json: bool) -> anyhow::Result<ExitCode> {
    let path = args.path.unwrap_or_else(|| args.ours.clone());
    let options = MergeOptions {
        line_rescue: !args.no_line_rescue,
        ..MergeOptions::default()
    };
    let outcome = merge_files(
        &path,
        &read(&args.base)?,
        &read(&args.ours)?,
        &read(&args.theirs)?,
        &options,
    );
    let code = exit_code(&outcome);
    let merged = match &args.output {
        Some(out) => {
            std::fs::write(out, &outcome.merged).with_context(|| format!("cannot write {out}"))?;
            None
        }
        None if json => match String::from_utf8(outcome.merged.clone()) {
            Ok(text) => Some(text),
            Err(_) => bail!("the result is not UTF-8 and cannot go into JSON: use -o"),
        },
        None => None,
    };
    if !json {
        report_conflicts(&outcome);
    }
    let to_stdout = args.output.is_none();
    let document = Document {
        path,
        clean: outcome.clean,
        conflicts: outcome.conflicts,
        stats: outcome.stats,
        output: args.output,
        merged,
    };
    output::emit(json, &document, |out| {
        if to_stdout {
            out.write_all(&outcome.merged)?;
        }
        Ok(())
    })?;
    Ok(code)
}

/// Git's own test for a binary file: a NUL byte near the start.
fn is_binary(bytes: &[u8]) -> bool {
    bytes[..bytes.len().min(8000)].contains(&0)
}

pub fn run_driver(args: DriverArgs, json: bool) -> anyhow::Result<ExitCode> {
    let (base, ours, theirs) = (read(&args.base)?, read(&args.ours)?, read(&args.theirs)?);
    let outcome = if [&base, &ours, &theirs].into_iter().any(|v| is_binary(v)) {
        MergeOutcome {
            merged: ours,
            clean: false,
            conflicts: vec![Conflict {
                entity: file_entity_id(&args.path),
                reason: "binary file".to_string(),
            }],
            stats: MergeStats {
                conflicted: 1,
                fallback_whole_file: true,
                ..MergeStats::default()
            },
        }
    } else {
        merge_files(&args.path, &base, &ours, &theirs, &MergeOptions::default())
    };
    std::fs::write(&args.ours, &outcome.merged)
        .with_context(|| format!("cannot write {}", args.ours))?;
    let code = exit_code(&outcome);
    if !json {
        report_conflicts(&outcome);
    }
    let document = Document {
        path: args.path,
        clean: outcome.clean,
        conflicts: outcome.conflicts,
        stats: outcome.stats,
        output: Some(args.ours),
        merged: None,
    };
    output::emit(json, &document, |_| Ok(()))?;
    Ok(code)
}

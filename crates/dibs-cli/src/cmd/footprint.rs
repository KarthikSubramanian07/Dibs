//! `dibs footprint --base REV [--head REV]`

use std::process::ExitCode;

use anyhow::Context;
use dibs_core::{Change, footprint_between};

use crate::{output, paths};

#[derive(clap::Args)]
pub struct Args {
    /// The commit the change starts from.
    #[arg(long)]
    base: String,
    /// The commit the change ends at. The working tree when left out,
    /// including files that are new and not yet added.
    #[arg(long)]
    head: Option<String>,
}

pub fn run(args: Args, json: bool) -> anyhow::Result<ExitCode> {
    let repo = paths::repo_here().context("not in a Git repository")?;
    // The document is the core's `TreeFootprint` as it is:
    // {"base", "head", "files": [{"path", "status"}], "entities": [{"id", "change"}]}
    let footprint = footprint_between(&repo, &args.base, args.head.as_deref())?;
    output::emit(json, &footprint, |out| {
        for entry in &footprint.entities {
            let change = match entry.change {
                Change::Body => "body",
                Change::Sig => "sig",
                Change::Add => "add",
                Change::Del => "del",
            };
            writeln!(out, "{change}\t{}", entry.id)?;
        }
        Ok(())
    })?;
    Ok(ExitCode::SUCCESS)
}

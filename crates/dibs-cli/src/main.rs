//! The `dibs` command line tool (PROTOCOL.md section 10).
//!
//! This file holds the command table and nothing else. Each command is a
//! module in `cmd/` with an `Args` struct and a `run` function that returns
//! the exit code. Every command takes `--json` and then prints exactly one
//! JSON document on standard output, also when it fails: the document is
//! then `{"error": "..."}`.
//!
//! Exit codes: 0 for success, 1 for a merge with conflicts, 2 for an error.
//! `merge-driver` exits 129 on an error, because Git reads any status up to
//! 128 from a merge driver as "there were conflicts".
//!
//! # Adding a command
//!
//! The protocol names more commands than this crate has: `replay`,
//! `receipt verify`, and the agent commands `join`, `map`, `call`,
//! `release`, `who`, `sync`, `land` and `hook`. To add one, write
//! `cmd/<name>.rs` with `Args` and `run`, add a variant to [`Command`] and
//! an arm to [`run`]. Use `output::emit` for the result so that `--json`
//! behaves like everywhere else. What a command needs from the core is in
//! the `dibs-core` crate: `index_tree`, `footprint_between`,
//! `footprint_of_files` and `merge_files` share no state, so `replay` can
//! call them from as many threads as it likes.

mod cmd;
mod output;
mod paths;

use std::process::ExitCode;

use clap::{Parser, Subcommand};

/// Exit code for an error in any command but the merge driver.
const FAILURE: u8 = 2;
/// Exit code for an error in the merge driver: above 128, so that Git stops
/// the merge instead of recording a conflict.
const DRIVER_FAILURE: u8 = 129;

#[derive(Parser)]
#[command(
    name = "dibs",
    version,
    about = "Version control for teams of AI agents"
)]
struct Cli {
    /// Print one JSON document instead of text.
    #[arg(long, global = true)]
    json: bool,
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// List entities and coupling edges of files.
    Index(cmd::index::Args),
    /// List the entities a change touches.
    Footprint(cmd::footprint::Args),
    /// Name the entity that contains a line.
    Locate(cmd::locate::Args),
    /// Merge three versions of a file by entities.
    Merge(cmd::merge::Args),
    /// The same merge in the form Git calls a merge driver with.
    MergeDriver(cmd::merge::DriverArgs),
}

fn run(command: Command, json: bool) -> (anyhow::Result<ExitCode>, u8) {
    match command {
        Command::Index(args) => (cmd::index::run(args, json), FAILURE),
        Command::Footprint(args) => (cmd::footprint::run(args, json), FAILURE),
        Command::Locate(args) => (cmd::locate::run(args, json), FAILURE),
        Command::Merge(args) => (cmd::merge::run(args, json), FAILURE),
        Command::MergeDriver(args) => (cmd::merge::run_driver(args, json), DRIVER_FAILURE),
    }
}

fn main() -> ExitCode {
    let cli = Cli::parse();
    let (result, failure) = run(cli.command, cli.json);
    result.unwrap_or_else(|error| {
        output::error(cli.json, &error);
        ExitCode::from(failure)
    })
}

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
//! # Agent commands
//!
//! `join`, `leave`, `map`, `call`, `release`, `who`, `sync`, `land` and
//! `hook pre-edit` talk to `simon` over HTTP through the `dibs-client`
//! crate. They read `DIBS_URL`, `DIBS_AGENT` and `DIBS_TOKEN`. A denied
//! claim and a rejected landing exit 1: the command worked and the answer
//! was no.
//!
//! # Other commands
//!
//! An unknown subcommand `dibs NAME ARGS...` runs `dibs-NAME ARGS...`, found
//! next to this binary first and then on `PATH`, the way Git runs `git-NAME`.
//! `dibs replay` is `dibs-replay`.
//!
//! # Adding a command
//!
//! Write `cmd/<name>.rs` with `Args` and `run`, add a variant to [`Command`]
//! and an arm to [`run`]. Use `output::emit` for the result so that `--json`
//! behaves like everywhere else.

mod agent;
mod cmd;
mod output;
mod paths;

use std::ffi::OsString;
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
    about = "Version control for teams of AI agents",
    allow_external_subcommands = true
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
    /// Register with simon and print the environment to export.
    Join(cmd::team::JoinArgs),
    /// Leave the team and give back every claim.
    Leave(cmd::team::LeaveArgs),
    /// Who holds what.
    Map(cmd::team::MapArgs),
    /// Call dibs on entities before changing them (also `dibs claim`).
    #[command(alias = "claim")]
    Call(cmd::team::CallArgs),
    /// Give dibs back.
    Release(cmd::team::ReleaseArgs),
    /// Who has dibs on one entity.
    Who(cmd::team::WhoArgs),
    /// Bring the worktree up to the trunk with the entity merge.
    Sync(cmd::flow::SyncArgs),
    /// Commit if needed and land through the gate.
    Land(cmd::flow::LandArgs),
    /// Editor hooks.
    #[command(subcommand)]
    Hook(cmd::hook::Hook),
    /// Receipts: check a ledger.
    #[command(subcommand)]
    Receipt(cmd::receipt::Receipt),
    #[command(external_subcommand)]
    External(Vec<OsString>),
}

fn run(command: Command, json: bool) -> (anyhow::Result<ExitCode>, u8) {
    match command {
        Command::Index(args) => (cmd::index::run(args, json), FAILURE),
        Command::Footprint(args) => (cmd::footprint::run(args, json), FAILURE),
        Command::Locate(args) => (cmd::locate::run(args, json), FAILURE),
        Command::Merge(args) => (cmd::merge::run(args, json), FAILURE),
        Command::MergeDriver(args) => (cmd::merge::run_driver(args, json), DRIVER_FAILURE),
        Command::Join(args) => (cmd::team::join(args, json), FAILURE),
        Command::Leave(args) => (cmd::team::leave(args, json), FAILURE),
        Command::Map(args) => (cmd::team::map(args, json), FAILURE),
        Command::Call(args) => (cmd::team::call(args, json), FAILURE),
        Command::Release(args) => (cmd::team::release(args, json), FAILURE),
        Command::Who(args) => (cmd::team::who(args, json), FAILURE),
        Command::Sync(args) => (cmd::flow::sync(args, json), FAILURE),
        Command::Land(args) => (cmd::flow::land(args, json), FAILURE),
        Command::Hook(hook) => (cmd::hook::run(hook, json), FAILURE),
        Command::Receipt(receipt) => (cmd::receipt::run(receipt, json), FAILURE),
        Command::External(argv) => (external(argv, json), FAILURE),
    }
}

/// Run `dibs-NAME` for an unknown subcommand, next to this binary first and
/// then on `PATH`, with the remaining arguments. Its exit status is ours.
fn external(argv: Vec<OsString>, json: bool) -> anyhow::Result<ExitCode> {
    use anyhow::Context;
    let (name, rest) = argv.split_first().context("no subcommand")?;
    let program = format!("dibs-{}", name.to_string_lossy());
    let beside = std::env::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(|dir| dir.join(&program)))
        .filter(|path| path.is_file());
    let target = beside
        .map(OsString::from)
        .unwrap_or_else(|| OsString::from(&program));
    let mut command = std::process::Command::new(&target);
    if json {
        command.arg("--json");
    }
    command.args(rest);
    let status = match command.status() {
        Ok(status) => status,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            anyhow::bail!(
                "'{}' is not a dibs command, and no {program} was found next to dibs or on PATH; see dibs --help",
                name.to_string_lossy()
            )
        }
        Err(error) => return Err(error).with_context(|| format!("cannot run {program}")),
    };
    Ok(ExitCode::from(
        status.code().map_or(FAILURE, |c| c.clamp(0, 255) as u8),
    ))
}

fn main() -> ExitCode {
    let cli = Cli::parse();
    let (result, failure) = run(cli.command, cli.json);
    result.unwrap_or_else(|error| {
        output::error(cli.json, &error);
        ExitCode::from(failure)
    })
}

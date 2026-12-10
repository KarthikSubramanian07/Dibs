//! `dibs-replay`: replay the merges of a real repository through four merge
//! engines, and measure how often concurrent topics collide at the level of
//! the file and of the function.
//!
//! Input is a corpus written by `experiments/replay/corpus` and the git
//! directory its object ids live in. See `experiments/replay/README.md`.

mod blobs;
mod collide;
mod corpus;
mod engines;
mod replay;
mod report;
mod util;

use std::collections::{BTreeMap, HashSet};
use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail};
use clap::{Parser, Subcommand};
use serde::Serialize;
use serde_json::{Value, json};

use crate::blobs::BlobReader;
use crate::collide::Bootstrap;
use crate::corpus::Record;
use crate::engines::{Engine, Workspace};
use crate::replay::{MergeReplay, Topic};

#[derive(Parser)]
#[command(
    name = "dibs-replay",
    version,
    about = "Replay real merges and measure collisions"
)]
struct Cli {
    #[command(subcommand)]
    command: Cmd,
}

#[derive(Subcommand)]
enum Cmd {
    /// Replay one corpus and write <repo>.json.
    Run(RunArgs),
    /// Join an engines-only report and a collisions-only report of the same
    /// repository into one <repo>.json.
    Combine {
        #[arg(long)]
        out: PathBuf,
        /// Report with the engine replay.
        #[arg(long)]
        engines: PathBuf,
        /// Report with the collision curves.
        #[arg(long)]
        collide: PathBuf,
    },
    /// Combine <repo>.json files into the compact summary the web app and
    /// the model loader read.
    Summary {
        /// Where to write the summary.
        #[arg(long)]
        out: PathBuf,
        /// Report files written by `run`.
        reports: Vec<PathBuf>,
    },
}

#[derive(clap::Args)]
struct RunArgs {
    /// The corpus, `merges.jsonl`.
    #[arg(long)]
    corpus: PathBuf,
    /// Git directory that holds the objects (the corpus `work.git`, or the
    /// bare source clone).
    #[arg(long)]
    git_dir: PathBuf,
    /// Report to write.
    #[arg(long)]
    out: PathBuf,
    /// Also write every replayed merge, one JSON line each.
    #[arg(long)]
    calls: Option<PathBuf>,
    /// Append every replayed merge to this file as soon as it is done, and
    /// on start skip the merges it already holds. Lets a long run stop and
    /// continue.
    #[arg(long)]
    checkpoint: Option<PathBuf>,
    /// Stop handing out new merges after this many seconds, finish the ones
    /// in flight and write a report marked partial. 0 means no limit.
    #[arg(long, default_value_t = 0)]
    stop_after_secs: u64,
    /// Name of the repository in the report. Defaults to the corpus summary.
    #[arg(long)]
    name: Option<String>,
    /// Engines to run, comma separated.
    #[arg(long, default_value = "git,mergiraf,weave,dibs", value_delimiter = ',')]
    engines: Vec<String>,
    /// Slow engines: they run on every file git reported as conflicted and
    /// on a seeded sample of the others (`--clean-rate`). The other engines
    /// run on every file. Empty runs every engine on every file.
    #[arg(long, default_value = "mergiraf,weave", value_delimiter = ',')]
    subset_engines: Vec<String>,
    /// Share of the files git merged cleanly that the slow engines also run
    /// on.
    #[arg(long, default_value_t = 0.05)]
    clean_rate: f64,
    /// Replay only this many merges with both-changed files, drawn at random
    /// with `--seed`. 0 replays all of them.
    #[arg(long, default_value_t = 0)]
    sample: usize,
    #[arg(long, default_value_t = 20_261_210)]
    seed: u64,
    /// Worker threads. Each runs its own git cat-file and engine processes.
    #[arg(long, default_value_t = 4)]
    workers: usize,
    /// Time limit for one engine call, in milliseconds.
    #[arg(long, default_value_t = 30_000)]
    timeout_ms: u64,
    /// Skip the merge engines (collision curves only).
    #[arg(long)]
    no_engines: bool,
    /// Skip the collision curves (engines only).
    #[arg(long)]
    no_collide: bool,
    /// Bootstrap replicates for the collision intervals.
    #[arg(long, default_value_t = 1000)]
    bootstrap: usize,
}

struct Job {
    idx: usize,
    rec: Record,
    engines: bool,
    topic: bool,
}

enum Out {
    Merge(Box<MergeReplay>),
    Topic(Box<Topic>),
    Failed(usize, String),
}

fn main() -> Result<()> {
    let cli = Cli::parse();
    match cli.command {
        Cmd::Run(args) => run(args),
        Cmd::Summary { out, reports } => summary(&out, &reports),
        Cmd::Combine {
            out,
            engines,
            collide,
        } => combine(&out, &engines, &collide),
    }
}

fn run(args: RunArgs) -> Result<()> {
    let started = Instant::now();
    let date = util::utc_now();
    let corpus_summary = corpus::read_summary(&args.corpus);
    let name = args
        .name
        .clone()
        .or_else(|| corpus_summary.as_ref().map(|s| s.repo.clone()))
        .filter(|n| !n.is_empty())
        .context("no --name and no summary.json next to the corpus")?;

    // Engines: keep the ones that are installed, and say which were missing.
    let mut engines = Vec::new();
    let mut versions = BTreeMap::new();
    let mut missing = Vec::new();
    if !args.no_engines {
        for name in &args.engines {
            let e = Engine::parse(name)?;
            match e.version() {
                Some(v) => {
                    versions.insert(e.name().to_string(), v);
                    engines.push(e);
                }
                None => missing.push(e.name().to_string()),
            }
        }
        if !missing.is_empty() {
            eprintln!("warning: not installed, skipped: {}", missing.join(", "));
        }
    }
    let git_version = Engine::Git.version().unwrap_or_default();
    let subset: Vec<Engine> = args
        .subset_engines
        .iter()
        .filter(|s| !s.is_empty())
        .map(|s| Engine::parse(s))
        .collect::<Result<_>>()?;
    let plan = replay::Plan {
        full: engines
            .iter()
            .copied()
            .filter(|e| !subset.contains(e))
            .collect(),
        subset: engines
            .iter()
            .copied()
            .filter(|e| subset.contains(e))
            .collect(),
        clean_rate: args.clean_rate,
        seed: args.seed,
    };

    // Which records get the engines.
    let mut sample_info = json!({"mode": "all"});
    let engine_lines: Option<HashSet<usize>> = if !engines.is_empty() && args.sample > 0 {
        let (total, with) = corpus::lines_with_both(&args.corpus)?;
        let picked = util::sample_indices(with.len(), args.sample, args.seed);
        sample_info = json!({
            "mode": "sample",
            "records": total,
            "records_with_both": with.len(),
            "sampled": picked.len(),
            "seed": args.seed,
            "how": "uniform without replacement over records with a non-empty both list",
        });
        Some(picked.into_iter().map(|i| with[i]).collect())
    } else {
        None
    };
    let collide = !args.no_collide;
    // Merges already replayed by an earlier, interrupted run.
    let mut done: Vec<MergeReplay> = Vec::new();
    if let Some(path) = args.checkpoint.as_ref().filter(|p| p.exists()) {
        let text = std::fs::read_to_string(path)?;
        for line in text.lines() {
            // A run killed mid-write leaves a partial last line.
            if let Ok(m) = serde_json::from_str::<MergeReplay>(line) {
                done.push(m);
            }
        }
        eprintln!(
            "resuming: {} merges already in {}",
            done.len(),
            path.display()
        );
    }
    let done_idx: HashSet<usize> = done.iter().map(|m| m.idx).collect();
    let wanted_total = match (&engine_lines, engines.is_empty()) {
        (_, true) => 0,
        (Some(set), _) => set.len(),
        (None, _) => corpus::lines_with_both(&args.corpus)?.1.len(),
    };
    let mut checkpoint = match &args.checkpoint {
        Some(path) => Some(
            std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(path)
                .with_context(|| format!("open {}", path.display()))?,
        ),
        None => None,
    };
    let mut stopped_early = false;
    if engines.is_empty() && !collide {
        bail!("nothing to do: no engines and --no-collide");
    }

    let (job_tx, job_rx) = mpsc::sync_channel::<Job>(args.workers * 8);
    let job_rx = Arc::new(Mutex::new(job_rx));
    let (out_tx, out_rx) = mpsc::channel::<Out>();
    let timeout = Duration::from_millis(args.timeout_ms);
    let mut merges: Vec<MergeReplay> = Vec::new();
    let mut topics: Vec<Topic> = Vec::new();
    let mut failures: Vec<(usize, String)> = Vec::new();
    let mut mainline = 0usize;
    let mut records = 0usize;

    std::thread::scope(|scope| -> Result<()> {
        for _ in 0..args.workers.max(1) {
            let job_rx = Arc::clone(&job_rx);
            let out_tx = out_tx.clone();
            let plan = plan.clone();
            let git_dir = args.git_dir.clone();
            scope.spawn(move || {
                let mut blobs = BlobReader::new(&git_dir).expect("start git cat-file");
                let ws = Workspace::new(timeout).expect("create a scratch directory");
                loop {
                    let job = match job_rx.lock().expect("job queue").recv() {
                        Ok(job) => job,
                        Err(_) => break,
                    };
                    if job.topic {
                        let out = match replay::topic_footprint(job.idx, &job.rec, &mut blobs) {
                            Ok(t) => Out::Topic(Box::new(t)),
                            Err(e) => Out::Failed(job.idx, format!("footprint: {e:#}")),
                        };
                        let _ = out_tx.send(out);
                    }
                    if job.engines {
                        let out =
                            match replay::replay_merge(job.idx, &job.rec, &mut blobs, &ws, &plan) {
                                Ok(m) => Out::Merge(Box::new(m)),
                                Err(e) => Out::Failed(job.idx, format!("replay: {e:#}")),
                            };
                        let _ = out_tx.send(out);
                    }
                }
            });
        }
        drop(out_tx);

        let collector = scope.spawn(move || {
            let (mut m, mut t, mut f) = (Vec::new(), Vec::new(), Vec::new());
            let start = Instant::now();
            for out in out_rx {
                match out {
                    Out::Merge(x) => {
                        if let Some(file) = checkpoint.as_mut() {
                            let mut line = serde_json::to_vec(&*x).expect("serialize");
                            line.push(b'\n');
                            file.write_all(&line).expect("write checkpoint");
                        }
                        m.push(*x);
                        if m.len() % 250 == 0 {
                            eprintln!(
                                "  {} merges replayed, {} topics, {:.0} s",
                                m.len(),
                                t.len(),
                                start.elapsed().as_secs_f64()
                            );
                        }
                    }
                    Out::Topic(x) => {
                        t.push(*x);
                        if t.len() % 2000 == 0 {
                            eprintln!(
                                "  {} topics, {} merges replayed, {:.0} s",
                                t.len(),
                                m.len(),
                                start.elapsed().as_secs_f64()
                            );
                        }
                    }
                    Out::Failed(i, e) => f.push((i, e)),
                }
            }
            (m, t, f)
        });

        // Produce jobs in corpus order.
        let mut reader = corpus::open(&args.corpus)?;
        let mut line = String::new();
        let mut idx = 0usize;
        loop {
            line.clear();
            if reader.read_line(&mut line)? == 0 {
                break;
            }
            if args.stop_after_secs > 0 && started.elapsed().as_secs() >= args.stop_after_secs {
                stopped_early = true;
                break;
            }
            let wanted_engine = !engines.is_empty()
                && !done_idx.contains(&idx)
                && engine_lines.as_ref().is_none_or(|set| set.contains(&idx));
            if wanted_engine || collide {
                let rec: Record = serde_json::from_str(&line)
                    .with_context(|| format!("corpus line {}", idx + 1))?;
                let topic = collide && rec.mainline;
                mainline += usize::from(rec.mainline);
                let engines_here = wanted_engine && !rec.both.is_empty();
                if topic || engines_here {
                    job_tx
                        .send(Job {
                            idx,
                            rec,
                            engines: engines_here,
                            topic,
                        })
                        .ok();
                }
            }
            idx += 1;
        }
        records = idx;
        if stopped_early {
            records = corpus::lines_with_both(&args.corpus)?.0;
        }
        drop(job_tx);
        let (m, t, f) = collector.join().expect("collector");
        merges = m;
        topics = t;
        failures = f;
        Ok(())
    })?;

    let resumed = done.len();
    merges.extend(done);
    merges.sort_by_key(|m| m.idx);
    merges.dedup_by_key(|m| m.idx);
    topics.sort_by_key(|t| t.idx);
    failures.sort();
    eprintln!(
        "done: {} merges replayed, {} topics, {} failures, {:.0} s",
        merges.len(),
        topics.len(),
        failures.len(),
        started.elapsed().as_secs_f64()
    );

    if let Some(path) = &args.calls {
        let mut w = std::io::BufWriter::new(
            std::fs::File::create(path).with_context(|| format!("create {}", path.display()))?,
        );
        for m in &merges {
            serde_json::to_writer(&mut w, m)?;
            w.write_all(b"\n")?;
        }
    }

    let boot = Bootstrap {
        reps: args.bootstrap,
        seed: args.seed,
        ..Bootstrap::default()
    };
    let engines_report = (!engines.is_empty()).then(|| report::engines_report(&merges, &engines));
    let collide_report = collide.then(|| report::collide_report(&topics, mainline, &boot));

    let command: Vec<String> = std::env::args().collect();
    let (dibs_commit, dibs_dirty) = dibs_commit();
    let doc = json!({
        "schema": "dibs-replay/v1",
        "repo": name,
        "synthetic": false,
        "provenance": {
            "command": command.join(" "),
            "date": date,
            "wall_seconds": util::round3(started.elapsed().as_secs_f64()),
            "dibs_commit": dibs_commit,
            "dibs_worktree_dirty": dibs_dirty,
            "tools": {"git": git_version, "engines": versions, "missing": missing},
            "corpus": {
                "path": args.corpus.display().to_string(),
                "records": records,
                "summary": corpus_summary,
            },
            "repo_head": corpus_summary.as_ref().map(|s| s.head.clone()),
            "workers": args.workers,
            "timeout_ms": args.timeout_ms,
            "host": host(),
            "failures": failures.len(),
            "failure_examples": failures.iter().take(20).map(|(i, e)| json!({"line": i + 1, "error": e})).collect::<Vec<_>>(),
        },
        "selection": sample_info,
        "progress": {
            "complete": !stopped_early && (engines.is_empty() || merges.len() >= wanted_total),
            "merges_wanted": wanted_total,
            "merges_replayed": merges.len(),
            "merges_from_checkpoint": resumed,
            "stopped_early": stopped_early,
        },
        "plan": {
            "full_engines": plan.full,
            "subset_engines": plan.subset,
            "subset_files": "every file git reported as conflicted, and a seeded sample of the others",
            "clean_rate": plan.clean_rate,
            "seed": plan.seed,
        },
        "engines": engines_report,
        "collide": collide_report,
    });
    write_json(&args.out, &doc)?;
    eprintln!("wrote {}", args.out.display());
    Ok(())
}

fn write_json<T: Serialize>(path: &Path, value: &T) -> Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let mut text = serde_json::to_string_pretty(value)?;
    text.push('\n');
    std::fs::write(path, text).with_context(|| format!("write {}", path.display()))
}

fn dibs_commit() -> (String, bool) {
    let out = |args: &[&str]| {
        Command::new("git")
            .args(args)
            .output()
            .ok()
            .filter(|o| o.status.success())
            .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
    };
    let commit = out(&["rev-parse", "HEAD"]).unwrap_or_else(|| "unknown".to_string());
    let dirty = out(&["status", "--porcelain", "--", "crates"]).is_some_and(|s| !s.is_empty());
    (commit, dirty)
}

fn host() -> Value {
    let sysctl = |key: &str| {
        Command::new("sysctl")
            .args(["-n", key])
            .output()
            .ok()
            .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
    };
    json!({
        "os": std::env::consts::OS,
        "arch": std::env::consts::ARCH,
        "cpu": sysctl("machdep.cpu.brand_string"),
        "cores": std::thread::available_parallelism().map(|n| n.get()).ok(),
    })
}

fn read_json(path: &Path) -> Result<Value> {
    let text = std::fs::read_to_string(path).with_context(|| format!("read {}", path.display()))?;
    Ok(serde_json::from_str(&text)?)
}

fn combine(out: &Path, engines: &Path, collide: &Path) -> Result<()> {
    let (e, c) = (read_json(engines)?, read_json(collide)?);
    if e["repo"] != c["repo"] {
        bail!("different repositories: {} and {}", e["repo"], c["repo"]);
    }
    if e["engines"].is_null() || c["collide"].is_null() {
        bail!("the first report must hold engines and the second collisions");
    }
    let mut doc = e.clone();
    doc["collide"] = c["collide"].clone();
    // Each half keeps its own provenance; the top level is the engine run's.
    doc["provenance"]["parts"] = json!({
        "engines": e["provenance"],
        "collide": c["provenance"],
        "combined_by": std::env::args().collect::<Vec<_>>().join(" "),
        "combined_at": util::utc_now(),
    });
    doc["provenance"]["command"] = json!(format!(
        "{} && {}",
        e["provenance"]["command"].as_str().unwrap_or(""),
        c["provenance"]["command"].as_str().unwrap_or("")
    ));
    write_json(out, &doc)?;
    eprintln!("wrote {}", out.display());
    Ok(())
}

/// The compact summary: the model loader format
/// (`dibs-model/replay-input/v0`) with extra keys for the web app. The
/// loader ignores keys it does not know.
fn summary(out: &Path, reports: &[PathBuf]) -> Result<()> {
    let mut repositories = Vec::new();
    let mut sources = Vec::new();
    let mut commits = Vec::new();
    for path in reports {
        let doc = read_json(path)?;
        if doc["synthetic"] != json!(false) {
            bail!("{} is not a recorded replay", path.display());
        }
        let prov = &doc["provenance"];
        sources.push(path.display().to_string());
        commits.push(
            prov["dibs_commit"]
                .as_str()
                .unwrap_or("unknown")
                .to_string(),
        );
        let mut repo = json!({
            "repo": doc["repo"],
            "revision": prov["repo_head"],
            "date": prov["date"],
            "command": prov["command"],
            "tools": prov["tools"],
        });
        let collide = &doc["collide"];
        if collide.is_object() {
            repo["changes"] = collide["topics"].clone();
            repo["span"] = collide["span"].clone();
            let mut grains = serde_json::Map::new();
            for (key, g) in collide["granularities"].as_object().into_iter().flatten() {
                grains.insert(
                    key.clone(),
                    json!({
                        "unit_touches": g["unit_touches"],
                        "footprint_sizes": g["footprint_sizes"],
                        "confidence": g["confidence"],
                        "collisions": g["collisions"],
                        "units": g["units"],
                        "effective_units": g["effective_units"],
                        "mean_footprint": g["mean_footprint"],
                        "pair_adjacent": g["pair_adjacent"],
                        "pair_random": g["pair_random"],
                    }),
                );
            }
            repo["granularities"] = Value::Object(grains);
            repo["git_conflict_windows"] = collide["git_conflict_windows"].clone();
            repo["sensitivity"] = collide["sensitivity"].clone();
        }
        let engines = &doc["engines"];
        if engines.is_object() {
            let mut per = serde_json::Map::new();
            for (key, s) in engines["per_engine"].as_object().into_iter().flatten() {
                per.insert(
                    key.clone(),
                    json!({
                        "calls": s["calls"], "clean": s["clean"], "conflict": s["conflict"],
                        "error": s["error"], "timeout": s["timeout"],
                        "clean_with_result": s["clean_with_result"],
                        "clean_equal": s["clean_equal"], "clean_ws_equal": s["clean_ws_equal"],
                        "clean_differs": s["clean_differs"],
                        "median_ms": s["time"]["median_ms"], "p90_ms": s["time"]["p90_ms"],
                        "vs_git": s["vs_git"],
                    }),
                );
            }
            repo["engines"] = json!({
                "selection": doc["selection"],
                "progress": doc["progress"],
                "plan": doc["plan"],
                "common": engines["common"],
                "files_total": engines["files_total"],
                "files_replayed": engines["files_replayed"],
                "files_skipped": engines["files_skipped"],
                "per_engine": per,
                "merges": engines["merges"],
                "entity_overlap": engines["entity_overlap"],
                "git_agrees_with_corpus": engines["git_agrees_with_corpus"],
                "git_disagrees_with_corpus": engines["git_disagrees_with_corpus"],
                "time_note": "External engines (git, mergiraf, weave) include starting a process; dibs runs in process.",
            });
        }
        repositories.push(repo);
    }
    commits.sort();
    commits.dedup();
    let command: Vec<String> = std::env::args().collect();
    let doc = json!({
        "schema": "dibs-model/replay-input/v0",
        "synthetic": false,
        "provenance": {
            "kind": "recorded",
            "source": sources.join(", "),
            "commit": commits.join(", "),
            "date": util::utc_now(),
            "command": command.join(" "),
        },
        "repositories": repositories,
    });
    write_json(out, &doc)?;
    eprintln!("wrote {}", out.display());
    Ok(())
}

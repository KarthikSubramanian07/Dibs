# The xdiff lab

A small, honest stand-in for a big benchmark.

The live experiment in `experiments/collide` puts several coding agents on the
same job at the same time: make Git's `xdiff` directory faster without changing
a byte of output. The job comes from Replit's public
[OptimizationBench](https://github.com/replit/optimization-bench) (tag
`optimbench-v1.0.0`), task `git-history-change-summary`. The official
environment for that task is a Linux x86-64 container with 29 GB of input
repositories. It does not run on a laptop without Docker.

This lab is what runs instead. It answers two questions about a candidate
change to `xdiff`, on macOS, in about a minute:

1. **Is it correct?** `check.sh` is the gate. It is meant to be the landing
   check: nothing reaches the trunk unless it passes.
2. **Is it faster?** `bench.sh` times it against the pristine build and says
   how much of the difference is noise.

**This is a local lab. It is not the official judge, and its numbers are not
benchmark scores.** Every script says so in its output. The section
[How the lab differs from the benchmark](#how-the-lab-differs-from-the-benchmark)
lists every deviation.

`lab` `benchmark-mirror` `git` `xdiff` `correctness-gate` `timing` `macos`

## Commands

```sh
# 1. Build the lab once (default location: <repository>/runs/lab).
#    --source is any full clone of git.git. It is only read.
experiments/collide/lab/setup.sh --source /path/to/git.git

# 2. A worktree for an agent, ready to build incrementally.
experiments/collide/lab/new-worktree.sh alice        # runs/lab/wt/alice, branch agent/alice

# 3. Edit files under xdiff/ in that worktree, then:
experiments/collide/lab/build.sh runs/lab/wt/alice          # incremental build only
experiments/collide/lab/check.sh runs/lab/wt/alice          # full gate
experiments/collide/lab/check.sh --quick runs/lab/wt/alice  # without the upstream tests
experiments/collide/lab/bench.sh runs/lab/wt/alice          # speedup with noise floor
experiments/collide/lab/bench.sh runs/lab/baseline          # noise floor only (A/A)
```

Without `--source`, setup clones `https://github.com/git/git.git` (about
300 MB). With it, the lab borrows objects from that clone for as long as it
lives, so keep the clone in place. `setup.sh --fresh` deletes an existing lab
first. Setup is resumable: a rerun skips the stages that are done.

Do not run a bare `make` in a lab worktree. Git's Makefile rebuilds everything
when the flags change, and the lab's flags live in `runs/lab/make.args`.
`build.sh`, `check.sh` and `bench.sh` all pass them.

Requirements: the Xcode command line tools (`cc`, `make`, `git`, `perl`) and
`python3` (standard library only). Developed and tested on macOS on Apple
Silicon with APFS, and untested anywhere else. The lab takes about 300 MB of
disk. Setup asks for 3 GB of free space as headroom.

## What setup builds

```
runs/lab/
  trunk.git/          bare repository. Branch "trunk", tag "lab-baseline".
  baseline/           worktree pinned to lab-baseline, built once, never edited
  wt/<name>/          agent worktrees, branch agent/<name>
  inputs/git/         shared clone of git.git, checked out at the pinned commit
  inputs/commits/     one commit list per diff-tree unit
  inputs/merge/NNNNN/ base, ours, theirs for each merge triple
  golden.json         what the baseline printed: sha256 and exit status per process
  tests-pristine.json outcome of every upstream test on the baseline
  make.args           the build arguments every tree in this lab uses
  lab.json            description of the lab, with setup timings
  logs/  tmp/
```

The trunk starts as one commit: the exported source of upstream Git commit
`a018953688f1b10bddf91bff8747068f5f4746a4`, the commit the task pins. Setup
checks that the tree id is `79a1f663a05401ad749f6116a4898e03f2388323`, which
is the `baseline_git_tree` the benchmark publishes for its own baseline, so
the two start from the same bytes. The commit is authored by
`Dibs Lab <lab@dibs.invalid>` at a fixed date, so its id is the same in every
lab: `7542e1c4cd74e997df7846fae116954ed617e83d`.

No worktree has the `trunk` branch checked out. Whatever lands a change is
free to move the branch.

## The workload

Seven units, the same seven as the task, with the same Git arguments and the
same process environment as the benchmark driver
(`environment/workload/task.py`). One Git process per unit for the first six,
one per triple for the seventh. All inputs come from the history of Git itself
and are pinned by id in [`workload/manifest.json`](workload/manifest.json).

| Unit | Command (after the common arguments) | Inputs |
| --- | --- | --- |
| `patch-myers` | `--diff-algorithm=myers -p --binary --full-index` | 1024 commits |
| `shortstat-myers` | `--diff-algorithm=myers --shortstat` | 1024 commits |
| `patch-histogram` | `--diff-algorithm=histogram -p --binary --full-index` | 768 commits |
| `patch-ignore-all-space` | `--diff-algorithm=myers -p --ignore-all-space` | 512 commits |
| `patch-patience` | `--diff-algorithm=patience -p` | 512 commits |
| `patch-full-context` | `--diff-algorithm=myers -p -U32767` | 512 commits |
| `merge-file` | `git merge-file -p -L ours -L base -L theirs ours base theirs` | 300 triples |

Common arguments of the first six:
`git --no-pager -C <repository> diff-tree --stdin -r --root --no-renames --no-ext-diff --no-textconv --no-color`.

How the inputs were chosen:

- **Units 1 to 3** use prefixes of the benchmark's own public batches for the
  Git repository. Those batches are contiguous slices of
  `git rev-list --topo-order --no-merges a018953`: positions 0 to 4095, 4096 to
  6143 and 6144 to 8191. The lab takes the first 1024, 1024 and 768 of them.
- **Units 4 to 6** draw from the rest of the non-merge history (position 8192
  on), ordered by `sha256("dibs-lab-1:commit:<id>")` and cut into three
  disjoint slices of 512.
- **Unit 7** walks two-parent merges in `sha256("dibs-lab-1:merge:<id>")`
  order. For a merge with exactly one merge base, each file that both sides
  changed to different text content gives one (base, ours, theirs) triple.
  At most two triples per merge, 300 in total. Some merge cleanly and some
  conflict, as in real history.

No commit appears in two units. The manifest is generated, not written by
hand, and the generator uses hashes rather than a random number generator, so
any Python version reproduces it:

```sh
python3 experiments/collide/lab/workload/gen-manifest.py --repo /path/to/git.git
```

This takes a few minutes, most of it merge base computation.

## check.sh

```
check.sh [--quick] [--keep-logs] <worktree>
```

Four steps, in order, stopping at the first failure:

1. **scope.** Compared with the lab baseline commit, only the 15 editable
   files may differ: `xdiff/xdiff.h`, `xdiffi.c`, `xdiffi.h`, `xemit.c`,
   `xemit.h`, `xhistogram.c`, `xinclude.h`, `xmacros.h`, `xmerge.c`,
   `xpatience.c`, `xprepare.c`, `xprepare.h`, `xtypes.h`, `xutils.c`,
   `xutils.h`. An added, removed or untracked file fails. So does more than
   2,000,000 bytes across the 15.
2. **build.** `make -j4` with the lab's recorded arguments. A checkout with no
   build outputs gets the baseline's first (see
   [Worktrees](#worktrees-without-a-full-build)), so this works on a scratch
   merge worktree too.
3. **golden.** The whole workload runs on the new `git`. For each process,
   the sha256 of stdout, the sha256 of stderr and the exit status must equal
   what the baseline produced at setup. The step stops at the first unit that
   differs.
4. **tests.** The nine upstream scripts the task names (`t4000`, `t4002`,
   `t4015`, `t4033`, `t4048`, `t4050`, `t4055`, `t6403`, `t6427`, with
   `GIT_SKIP_TESTS=t4015.129`). Every test must end as it does on the pristine
   source. A test that fails on the pristine source must keep failing, so
   platform failures do not block and cannot be "fixed" by accident either.
   `--quick` skips this step.

A failure prints one line with the reason on stderr and exits 1. The last line
of stdout is always one JSON object:

```json
{"ok": false, "reason": "golden: unit patch-myers process 1 of 1: stdout differs from baseline (...)", "failed_step": "golden", "build_ms": 2080, "golden_ms": 2971, "tests_ms": null, ...}
```

Logs of a failed check stay in `runs/lab/logs/`.

## bench.sh

```
bench.sh [--runs N] [--no-aa] [--units a,b] [--out FILE] <worktree>
```

- Rebuilds the tree first, so the numbers belong to the current sources.
- Runs one warmup repetition, then `N` measured ones (default 7).
- In each repetition every unit runs three times back to back: baseline,
  candidate, baseline again. The arm that goes first rotates from one
  repetition to the next, so no arm always runs on a cold or warm machine.
- The clock covers each Git process from start to exit, with stdout going to
  a file, as in the benchmark. Hashing the output happens outside the clock.
- Every timed process is compared with the golden outputs. A tree that prints
  the wrong bytes gets an error, not a number.
- Per unit, speedup is `median(baseline) / median(candidate)`. Overall is the
  geometric mean of the seven, so each unit counts equally, as in the task.
- Intervals are 95 percent percentile intervals from a paired bootstrap
  (10,000 resamples of the repetitions, independently per unit).
- The second baseline arm gives a baseline against baseline comparison from
  the same session. That A/A interval is the noise floor. The verdict line
  only says "faster" when the candidate's interval clears both 1 and the
  noise floor.
- CPU time (user plus system) is reported next to wall clock, with its own
  noise floor and verdict. It is far less sensitive to other work on the
  machine. It is not what the task scores.
- The load average before and after the session is recorded. When the machine
  was busy the output says so.

Tables go to stderr. The last line of stdout is one JSON object with both
comparisons. Raw observations are kept in `runs/lab/logs/`.

## Worktrees without a full build

A full build of Git takes minutes. An agent that waits minutes before its first
compile, or a landing check that rebuilds the world for every candidate, would
make the experiment about build time. So `new-worktree.sh` (and `check.sh`, for
a checkout it has not seen) does this instead:

1. Every build output of `baseline/` is cloned into the new tree with
   `clonefile(2)`. On APFS a clone shares data blocks with the original, so it
   is fast and takes almost no disk space.
2. Every source file that is identical to the baseline gets the timestamp of
   its twin in `baseline/`. To `make`, the new tree now looks exactly like the
   finished baseline build.
3. One `make` regenerates the few outputs that carry absolute paths
   (`bin-wrappers/`, generated scripts). It compiles nothing when the tree is
   at the baseline. If the trunk has moved on, it compiles what changed.

Three details make this safe:

- Every tree in a lab is built with the same arguments (`make.args`), and with
  fixed version metadata, so neither the flags check in Git's Makefile nor a
  new commit id triggers a rebuild.
- Git's Makefile makes every object depend on each `.depend` directory that
  does not exist yet. The clone step therefore creates the empty ones too.
- The upstream tests run with `GIT_TEST_INSTALLED` and `GIT_EXEC_PATH` set to
  the tree under test, as in the task's own command. They never go through
  `bin-wrappers/`, so a stale wrapper cannot make a test run the wrong binary.

One side effect: objects cloned from the baseline carry debug information that
points at source paths under `baseline/`. That matters only in a debugger.

## How the lab differs from the benchmark

| | Benchmark task | This lab |
| --- | --- | --- |
| Platform | Linux x86-64 container, GCC, 8 CPUs, 16 GiB | macOS arm64, Apple clang, the laptop as it is |
| Source | archive of Git `a018953`, tree `79a1f66` | the same tree, checked by id |
| Baseline commit | `92186d5` | `7542e1c` (same tree, different author line) |
| Build | `make -j8 CFLAGS="-O3 -g -ffile-prefix-map=..." NO_TCLTK=YesPlease` in a staging copy; Rust core, curl, expat, OpenSSL, gettext enabled | `make -j4 CFLAGS="-O3 -g" NO_TCLTK=YesPlease` in place and incremental, plus `NO_GETTEXT NO_CURL NO_EXPAT NO_OPENSSL NO_PYTHON NO_HOMEBREW NO_RUST`, and no file system monitor daemon |
| Input repositories | nine public ones (Git, Cargo, Django, Prettier, Laravel, HAProxy, Vue core, libuv, Sphinx), 29 GB, plus hidden ones for scoring | one: the history of Git |
| Scale | 32,768 commits in units 1 to 3, 10,350 in units 4 to 6, 800 merge triples | 2,816 commits in units 1 to 3, 1,536 in units 4 to 6, 300 merge triples |
| Processes | four per unit in units 1 to 3 (one per repository) | one per unit in units 1 to 6 |
| Arguments, environment | as in `task.py` | the same, copied from `task.py` |
| Output check | stdout and exit status byte for byte, stderr by message class, on public and hidden inputs | sha256 of stdout, exact stderr and exit status, against a baseline recorded on this machine. No hidden inputs |
| Tests | the nine scripts through `make -C t` | the same nine, run directly, four at a time, compared test by test |
| Other verification | fault injection on the command line, runs on 1, 2, 4 and 8 CPUs, public interface checks | none of these |
| Timing | isolated scoring host, 5 to 15 pairs with adaptive stopping, four-lane A/A | this machine, 7 pairs, one A/B/A rotation per unit |
| Result | a conservative speedup estimate on hidden inputs | ratio of medians with a bootstrap interval. A measurement, not a score |

Consequences worth knowing:

- **Golden outputs are local.** Binary patches contain zlib-compressed data,
  which depends on the zlib in use. The hashes in `golden.json` are compared
  only with outputs from the same machine and are not comparable with the
  hashes the benchmark publishes.
- **Rust is off.** The task builds Git's small Rust core (varint, hashing and
  loose object helpers, nothing `xdiff` calls). Cargo refuses to build a crate
  that sits inside another Cargo workspace, which is the case for the default
  lab location, and it keys its cache on absolute paths, which defeats reuse of
  build outputs across worktrees. The lab builds the C versions instead.
- **Process start is expensive on macOS.** `git version` took 7.3 ms of CPU
  time per process on the machine this was built on, measured while it was
  busy. The `merge-file` unit runs 300 short processes that each do a few
  milliseconds of merging at most, so most of its time is process start, and a
  faster `xdl_merge` moves the unit less here than it would where processes
  start faster. The lab drops the macOS file system monitor daemon from the
  build because linking its framework alone raised that figure to 11.5 ms.
- **One repository is not nine.** A change that helps Git's own history may
  help Rust, Python or JavaScript history more or less. The lab cannot tell.
- **A laptop is not a scoring host.** Other work on the machine shows up as a
  wide A/A interval. Read the noise floor before reading the speedup.
- **Passing here is necessary, not sufficient.** The benchmark also checks
  hidden inputs, injected faults and several CPU counts.

## Numbers from a real run

Everything below was measured in one night, 2026-12-09 to 2026-12-10, on one
machine: Apple Silicon,
8 cores, 8 GB of memory, macOS (Darwin 27.0), Apple clang 21, `make -j4`. The
machine was busy with unrelated builds the whole time, with a load average
between 11 and 25 on its 8 cores during the runs in this table. Read these as
what a crowded laptop does, not as best cases.

| Step | Time |
| --- | --- |
| `setup.sh --fresh`, start to finish | 205 s |
| the one full build inside it | 111 s |
| golden outputs inside it, two passes | 49 s |
| upstream tests on the baseline inside it | 16 s |
| `new-worktree.sh`: checkout, clone 1,352 outputs, settle (0 files compiled) | 3.7 s + 3.0 s + 4.2 s |
| second `make` in the new worktree, nothing to do | 2.1 s |
| rebuild after an edit to one xdiff file (1 compile, 1 archive, 10 links) | 6.9 s |
| `check.sh`, xdiff-only change, all four steps | 31.6 s (build 2.2 s, golden 15.8 s, tests 13.1 s) |
| `check.sh --quick` | 15.4 s |
| `check.sh` on a plain checkout with no build outputs | 40.8 s (build 7.7 s, including the clone of outputs) |
| `check.sh` on a tree that prints one wrong hunk header | fails at golden after 13.6 s |
| `check.sh` on a tree with an edit outside xdiff | fails at scope after 0.1 s |
| `bench.sh runs/lab/baseline`, 7 pairs plus warmup, two arms | 499 s |

Earlier full checks on the same machine, under heavier load, took 44.5 s and
47.8 s.

One pass over the workload costs the baseline about 14 s of CPU time (2.6 s,
2.1 s, 1.7 s, 1.5 s, 1.3 s, 1.7 s and 3.1 s for the seven units). Wall clock
on the busy machine was between 20 s and 39 s.

The noise floor from that A/A session, load average 12 at the start and 24 at
the end:

| Metric | Overall A/A ratio | 95% interval | Width |
| --- | --- | --- | --- |
| wall clock | 1.017 | [0.892, 1.212] | 32.0 points |
| CPU time | 1.020 | [0.963, 1.049] | 8.7 points |

An earlier A/A session at a load average near 20 gave [0.892, 1.117] for wall
clock and [0.992, 1.060] for CPU time. So on this machine, while it is busy,
wall clock cannot show a difference smaller than roughly 10 to 20 percent, and
CPU time cannot show one smaller than roughly 5 percent. Nobody has measured
the lab on an idle machine yet.

Disk: the lab is 272 MB after setup. `du` reports 771 MB for a fresh worktree
because it counts every clone in full. Free space on the volume dropped by
about 54 MB when one was created.

## Files

| File | Role |
| --- | --- |
| `setup.sh` | builds the lab |
| `new-worktree.sh` | creates an agent worktree that builds incrementally |
| `build.sh` | incremental build with the lab's arguments |
| `check.sh` | the correctness gate |
| `bench.sh` | timing against the baseline, with A/A |
| `lib.sh` | pinned ids, the editable file list, shared shell helpers |
| `hydrate.py` | clones build outputs into a checkout and aligns timestamps |
| `upstream-tests.py` | runs upstream test scripts and compares outcomes per test |
| `stats.py` | ratio of medians, paired bootstrap, noise floor verdict |
| `workload/manifest.json` | the pinned inputs |
| `workload/gen-manifest.py` | regenerates the manifest |
| `workload/run.py` | prepares inputs, runs, compares and measures the workload |

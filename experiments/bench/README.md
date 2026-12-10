# bench: the official judge on free compute

Dibs experiments produce candidate changes to Git's xdiff library. This folder
answers one question about them: how far can we get with the
[OptimizationBench](https://github.com/replit/optimization-bench) judge, for
the task `git-history-change-summary`, using only a standard GitHub-hosted
runner?

The short answer:

- The judge is public, needs no account, and runs in a "provisional" mode on
  any machine it accepts. That part is free.
- It does not accept a standard GitHub-hosted runner. The judge refuses to
  start on a Docker host with fewer than eight logical CPUs, and the runner has
  four. There is no flag to lower that number.
- The unmodified judge does run inside an 8-vCPU KVM guest booted on that same
  runner. Its correctness gates mean what they say there. Its timings do not
  mean what they mean on the reference machine, because eight guest CPUs share
  four host CPUs.
- So this pipeline produces one honest thing: **the official judge, in
  provisional mode, on a non-conforming host, labeled as such**. It never
  produces an official score.

## The label

Every number that leaves this pipeline carries this paragraph. `summarize.py`
writes it into the job summary and into every result file.

> Not an official OptimizationBench score. This is the benchmark's own judge
> (release optimbench-v1.0.0, provisional mode, pinned task image) run on a
> host that does not match the benchmark's scoring configuration. The
> benchmark specifies an Intel x86-64 machine with 8 dedicated judge CPUs,
> 16 GiB and SMT off, and reports claimable:false anywhere else. Correctness
> verdicts carry over to any host. Timings, speedups and OptimScore from this
> host are diagnostic only and must not be compared with, or quoted next to,
> numbers from the reference machine.

## What the judge requires

Quotes are from the benchmark at tag `optimbench-v1.0.0`
(commit `c119e10b36b824a244ee01aa879b99ebfccf5bc8`).

**Scoring host.** README, "Scoring":

> Score on the reference scoring machine, never inside the agent's container:
> Google Cloud `c4-standard-32` (Intel Xeon Platinum 8581C), one thread per
> core, with CPUs 0-7 for the judge and CPUs 8-15 for the system. Any other
> machine runs the full evaluation but reports `claimable: false`.

`docs/scoring-host-setup.md`:

> Score on your own Intel x86-64 Linux machine matching the documented scoring
> configuration: 8 dedicated judge CPUs, 16 GiB of memory for the task, SMT off
> (one thread per core), Docker with Buildx, and spare CPUs for the system
> outside the judge set.

**Provisional mode.** `docs/judge.md`:

> Local artifact-based `judge.score` needs no account, registered machine,
> image registry login, host-review approval or session-control receipt. If
> optional host registration is absent or denied, the judge still runs actual
> correctness, local interleaved A/B and A/A, and numeric interpretation with
> `claimable:false`. This is not a dry run or a registered cross-host score.

and, about what such a run may be used for:

> On unregistered hosts, `measurements.json` is `diagnostic_only:true`; do not
> aggregate those raw measurements into reviewed release/cross-host claims.

**Eight CPUs, enforced in code.** `docs/judge.md`:

> The judge probes the actual execution kernel, selects exactly eight observed
> CPU IDs and records whether pinning took effect. Unsupported or ineffective
> pinning does not qualify as an eight-CPU result.

The probe is `judge/score_host.py`. It starts a container from the task image,
reads `os.sched_getaffinity(0)` inside it, and raises
`Provisional scoring requires at least eight available logical CPUs` when the
list is shorter than eight. `judge.score`, `judge.score --gates-only` and
`judge.heldout_check` all go through an eight-CPU check before any gate runs,
so on a four-CPU host no judge entry point gets as far as building the
candidate.

**CPU subsets.** `docs/cpu-policy.md`:

> Correctness at 1, 2, 4 and 8 CPUs is required; official performance timing is
> at eight CPUs.

The subset replay asks Docker for the physical CPU sets `0`, `0,1`, `0,1,2,3`
and `0,1,2,3,4,5,6,7`. The same document says it "never substitutes thread
flags or remaps to other available CPUs".

**Task budget.** `tasks/git-history-change-summary/task.toml` declares
`cpus = 8`, `memory_mb = 16384`, `network_mode = "no-network"`, and a verifier
timeout of 7,200 seconds. Judge containers run with `--network none`,
`--memory 16g` and `--pids-limit 512` (`tests/judge.json`,
`tools/runner/docker_executor.py`). The memory value is a ceiling on the
container, not a reservation the host must hold free.

**Software.** README, "Setup":

> Requirements: Linux x86-64, Docker with BuildKit, Git LFS, and CPython 3.12
> or 3.14 for the host tools.

**Network.** The judge's containers have none. The host needs it three times,
all before timing: to pull the task image, to pull this task's Git LFS objects,
and to fetch the held-out repositories. The task README:

> Held-out inputs are fetch-only; verification acquires and authenticates them
> outside the repository. Expected outputs are stored with Git LFS.

The held-out side is ten public repositories (Neovim, mdBook, Click, ESLint,
Express, JUnit 5, mypy, pip, Prometheus, SQLAlchemy), cloned from GitHub and
checked against pinned commits.

**Git LFS.** The whole benchmark stores "about 16 GB in total" in LFS. This
task needs 13 objects, about 123 MB, and the clone must skip the rest:

| Objects under `tasks/git-history-change-summary/tests/heldout/` | Size |
| --- | --- |
| `expected/patch-myers` | 91.4 MB |
| `expected/patch-histogram` | 30.2 MB |
| `expected/shortstat-myers` | 0.26 MB |
| `files/` (7 case documents) | 1.4 MB |
| `references/` (3 receipts) | 0.11 MB |

One more rule from `docs/heldout-lfs.md` binds any CI pipeline:

> Do not cache or upload held-out bodies in CI artifacts.

This pipeline uploads the judge's result directory without files above 8 MB
and without the rebuilt source and build trees, and lists every file it left
out in `result-manifest.tsv`.

**Task image.** `public.ecr.aws/h1f5v5u6/optimbench` at digest
`sha256:7b994964fc10dee23188848bf92e7cf46dd9bdb1b26b4092319c99a5ea43d25a`,
pinned in the task's `task.toml`. Its manifest lists 22 layers and 2.37 GB
compressed. It holds the pinned Git source, the toolchain and the nine public
input histories.

## What a GitHub-hosted runner provides

From GitHub's documentation for
[GitHub-hosted runners](https://docs.github.com/en/actions/reference/runners/github-hosted-runners)
and [Actions limits](https://docs.github.com/en/actions/reference/limits),
read on 2026-12-09:

| | Standard Linux runner, public repository | Benchmark scoring host |
| --- | --- | --- |
| CPUs | 4 | 8 dedicated to the judge, 8 more for the system |
| Memory | 16 GB | 16 GiB for the task, plus the system's |
| Disk | 14 GB SSD guaranteed | not stated |
| CPU vendor | whatever the fleet assigns | Intel Xeon Platinum 8581C |
| SMT | not controllable | off |
| Tenancy | shared virtual machine | dedicated |
| Job time | up to 6 hours | not applicable |
| Cost | "free and unlimited on public repositories" | yours |

What the runs actually got, as read from the machines on 2026-12-09
(`host-facts.json` in each artifact):

| | Runner A | Runner B |
| --- | --- | --- |
| CPU model | Intel Xeon 6975P-C | Intel Xeon 6973P-C |
| Logical CPUs | 4 (2 cores, 2 threads each, SMT active) | 4 (2 cores, 2 threads each, SMT active) |
| Memory | 15.33 GiB | 15.61 GiB |
| Root disk | 145 GB, 88 GB free | 145 GB, 85 GB free |
| Virtualization | KVM, product `m8id.xlarge` | Hyper-V, product `Virtual Machine` |
| Kernel | 7.0.0-1018-aws | 7.0.0-1020-azure |
| `/dev/kvm` | present | present |
| Docker | 28.0.4 | 28.0.4 |

Two jobs started minutes apart landed on two different clouds and two
different CPU models. A timing from one hosted runner is not comparable with a
timing from the next one, before the benchmark's requirements even come up.
The free disk is far above the documented 14 GB, so the disk cleanup step in
the workflow only runs when it is needed.

## Check by check

| Judge requirement or check | On the runner directly | In the 8-vCPU guest on the runner |
| --- | --- | --- |
| Linux x86-64, Docker, Git LFS, CPython 3.12 | passes | passes |
| Judge runs as root, as in the benchmark's commands | passes with `sudo` | passes with `sudo` |
| `tools.scoring_host check` preflight | one finding: Docker bridge MTU/MSS rules not set | same finding; the repair is for cloud networks and was not applied |
| Locked host dependencies install with hashes | passes | passes |
| Pinned image pulls by digest | passes | passes |
| Source export with the benchmark's exporter | passes | passes |
| At least eight logical CPUs in the Docker host | **fails, judge stops here** | passes, with eight virtual CPUs on four host CPUs |
| Cpuset pinning to CPUs 0-7 takes effect | not reached | passes inside the guest; the guest CPUs are not pinned to anything |
| Physical CPU subsets 1, 2, 4, 8 for correctness | not reached | the sets exist in the guest; they are not physical |
| Intel CPU, SMT off, dedicated cores | fails | fails; the guest reports one thread per core because we told it to |
| 16 GiB for the task | about 16 GB in total | fails; the guest gets the host's memory minus 2.5 GB |
| Spare CPUs 8-15 for the system | fails | fails; the judge shares all eight |
| Host registered, fingerprint matches | fails | fails; `claimable:false` by design |
| Same-boot pristine control (`--session-control`) | not applicable | not used; it only matters on a registered host |
| Correctness gates | not reached | meaningful: they compare bytes, not time |
| A/A noise control, timings, OptimScore | not reached | runs; diagnostic only, see the label |

No check is overridden, patched or skipped. The judge source is the tagged
release, unmodified. The only thing this pipeline adds is the virtual machine
around it, and the label says so.

## What the pipeline does

`.github/workflows/bench-judge.yml` is started by hand:

```sh
gh workflow run bench-judge.yml -f ref=main -f candidate=baseline     -f mode=provisional
gh workflow run bench-judge.yml -f ref=main -f candidate=smoke-sizeof -f mode=provisional
```

| Input | Values |
| --- | --- |
| `ref` | git ref of this repository that holds the candidate |
| `candidate` | a directory name under [`candidates/`](candidates/README.md), or `baseline` |
| `mode` | `provisional`, `provisional-score-through`, `gates-only`, `image-check` |
| `host` | `kvm-8vcpu` (default) or `runner` |

Steps, in order:

1. Free disk space on the runner and pick the larger of its two disks.
2. With `host=kvm-8vcpu`, `kvm-guest.sh` boots an Ubuntu 24.04 cloud image
   under KVM with eight virtual CPUs and installs Docker, Git LFS and Python in
   it. With `host=runner` the next steps run on the runner itself.
3. `judge-host.sh` clones the benchmark at the pinned tag with
   `GIT_LFS_SKIP_SMUDGE=1`, checks the commit, and pulls only this task's LFS
   objects.
4. It pulls the task image by digest and copies `/app/git` out of a fresh
   container. That copy is the trusted pristine tree.
5. It copies the pristine tree and lays the candidate's 15 files over it. The
   diff against pristine goes into the artifact as `candidate.diff`.
6. It exports the candidate with `python3 -m tools.export_candidate_source`.
7. It runs `python3 -m judge.score --mode provisional --separate-sandbox` with
   the pinned image, under `taskset -c 0-7` and `--cpuset 0-7` when the host
   has eight CPUs.
8. It uploads the result directory and writes a job summary that puts the host
   facts next to the judge's verdict.

Modes:

- `provisional` adds `--stop-on-gate`, the command in the benchmark README.
- `provisional-score-through` omits it, the command in `docs/agent-runner.md`:
  a failed gate becomes a review flag and timing still runs.
- `gates-only` adds `--gates-only`: untimed gates, public inputs only.
- `image-check` does not call the judge at all. It runs the commands that the
  task's `instruction.md` gives an agent ("Build and check") inside the pinned
  image without network: rebuild, compare the seven public outputs, run the
  nine selected upstream suites. It needs no eight CPUs and takes minutes. It
  is the largest check of a candidate that a four-CPU runner supports without
  a virtual machine, and it is a public-input check, not a score.

`--separate-sandbox` is an operator attestation that the scorer is not the
agent's machine. It is true here: candidates are written elsewhere and each
run gets a fresh runner.

## Fetching a result

```sh
experiments/bench/fetch-result.sh <run-id>
```

downloads the run's artifact with `gh` and writes
`results/bench/<run-id>.json`: the judge's fields, the host facts, the run URL,
the commit, and the label.

## Files

| File | Purpose |
| --- | --- |
| `judge-host.sh` | everything from clone to judge on one Docker host |
| `kvm-guest.sh` | boots the 8-vCPU guest and runs `judge-host.sh` in it |
| `host_facts.py` | CPU model, CPU count, memory, virtualization, as read from the system |
| `summarize.py` | job summary and compact JSON from an output directory |
| `fetch-result.sh` | artifact of a run to `results/bench/<run-id>.json` |
| `candidates/` | the candidates, one directory each |

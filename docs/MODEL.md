# The model: how many agents a codebase can use

This page derives a small scaling law for teams of coding agents, fits it to
96 published points on agent team sizes, and states one
prediction that a measurement can prove wrong. The code is in `model/`, the
outputs in `results/model/`. Every number on this page comes from one
command:

```
cd model && uv run python -m dibs_model.report
```

It writes `results/model/summary.json`, `fits.json`, `prediction.json` and
the figures in `results/model/figures/`. Each JSON file records the commit,
the exact command, the library versions and the SHA-256 of the input data.

Three kinds of number appear below and are kept apart:

- **Published**: copied from Replit's article. Not measured here.
- **Fitted**: computed here from published numbers.
- **Model prediction**: what the law says would happen. Not a measurement.

## The short version

1. Two changes collide when they touch the same unit of code. If a pair
   collides with probability `c`, a team of `n` agents has on average
   `c n (n - 1) / 2` colliding pairs. That count grows with the square of
   the team, and `c` can be measured from a repository's history.
2. If some of the redo caused by collisions holds up the whole team, a
   simple round model turns into Gunther's Universal Scalability Law,
   `S(n) = s1 n / (1 + sigma (n - 1) + kappa n (n - 1))`, with a coherence
   term `kappa = phi r c / 2` that is proportional to the collision
   probability. Changing who owns what (files or functions) changes `c`,
   and so changes `kappa` by the same factor.
3. Fitted to Replit's 24 published curves (96 points), the law with
   `kappa` split into a property of the code times a property of the agent
   fits as well as 24 separate USL fits with 15 fewer parameters. But the
   data are thin: `kappa` is pinned down for only 2 of 24 curves, and no law
   predicts the 32-agent point better than "32 agents do what 16 did".
4. On Git, most of the flatness is contention (`sigma` near 1), not
   coherence. So, under its cautious reading, the law predicts that
   function-level ownership barely moves Claude Opus 5.5 on Git: from 1.29x
   to 1.31x at 32 agents even if ownership cut collisions by four. That is a model prediction, and the
   replay measurement of the real reduction is what it waits for.

## Part 1. Collisions

**Setting.** A codebase is a list of units: files, or functions. A change
touches unit `i` with weight `p_i`, where the `p_i` sum to one and are far
from uniform (a few hot units take most of the traffic). `n` agents work at
once, and each change touches about `k` units, drawn independently of the
other agents.

**Step 1: one pair.** Give each change a Poisson number of draws with mean
`k`. Then unit `i` is in a footprint with probability
`q_i = 1 - exp(-k p_i)`, independently of the other units, and two
independent changes share no unit with probability `prod_i (1 - q_i^2)`. So

    c = 1 - prod_i (1 - q_i^2)  ~  sum_i q_i^2  ~  k^2 / m_eff,
    m_eff = 1 / sum_i p_i^2.

`m_eff` is the effective number of units: `m` when traffic is uniform,
smaller when it is concentrated. This is the birthday problem with hot spots.

**Step 2: a team.** The expected number of colliding pairs is

    E[pairs] = c n (n - 1) / 2.

This needs no independence between pairs at all (linearity of expectation),
only that agents are exchangeable. The chance that at least one pair
collides has an exact product form for independent inclusions,
`1 - prod_i [(1 - q_i)^n + n q_i (1 - q_i)^(n - 1)]`, and is close to
`1 - exp(-c n (n - 1) / 2)` when no unit dominates (the Chen-Stein bound in
`collisions.poisson_error_bound` says how close).

**Step 3: granularity.** Sharing a function implies sharing its file, so
`c_function <= c_file`. Write `R = c_function / c_file`. To first order,
`R = rho^2 / G`, where `G` is how much larger the effective number of
functions is than the effective number of files and `rho` is how many
functions a change touches per file it touches
(`collisions.collision_reduction`).

**Checked.** Every closed form above is compared with a seeded Monte Carlo
simulation in `model/tests/test_montecarlo.py` and with exact enumeration on
small cases in `model/tests/test_collisions.py`.

## Part 2. From collisions to speedup

**Step 4: one round.** `n` agents each finish one task. A share `sigma0` of
each task needs a resource that serves one agent at a time, so the round
takes `1 + sigma0 (n - 1)` task-times before any collision.

**Step 5: what collisions cost.** About `c n (n - 1) / 2` changes collide
(the pair count; it overcounts rejections when three agents meet on one
unit, so it is an upper bound). Each costs `r` of a task to redo. A share
`phi` of that redo blocks everyone (for example while the trunk is broken or
a merge is being untangled); the rest is done by the affected agent while
the others carry on, so it is spread over `n` agents. The round takes

    T(n) = 1 + sigma0 (n - 1) + phi r c n (n - 1) / 2 + (1 - phi) r c (n - 1) / 2.

**Step 6: the law.** Capacity is work per time, `C(n) = n / T(n)`.
Collecting terms,

    C(n) = n / (1 + sigma (n - 1) + kappa n (n - 1)),
    kappa = phi r c / 2,
    sigma = sigma0 + (1 - phi) r c / 2.

This is exactly the Universal Scalability Law. Amdahl's law is the case
`kappa = 0`. The new part is what `kappa` is made of: a collision
probability that depends on the code and the ownership grain, times a redo
cost that depends on the agents and the process. The team peaks at
`N* = sqrt((1 - sigma) / kappa)` agents and gets slower after that.
`model/tests/test_speedup.py` checks the reduction against the round model
with simulated losses.

**Step 7: what ownership changes.** Moving ownership from files to
functions multiplies `c`, and therefore `kappa`, by `R`. Whether `sigma`
moves too depends on how much of the contention is collision redo, which a
speedup curve cannot tell. The cautious reading keeps `sigma`; the generous
reading multiplies it by `R` as well.

**Step 8: the claim that can be tested on published data.** Across tasks
`t` and models `m`, the law says

    kappa[t, m] = beta[m] * gamma[t],

with `gamma[t] = c_t / c_git` a property of the task's code and
`beta[m] = phi_m r_m c_git / 2` a property of the agent. This is the
"collision law" fitted below: one joint fit, 24 values of `s1` and `sigma`,
6 of `beta`, 3 of `gamma`. It has 57 parameters against 72 for 24 separate
USL fits.

## Part 3. What Replit's 96 points say

**The data (published).** Replit Frontier, "Throwing Headcount at the
Problem", 2026-11-19,
<https://frontier.replit.com/throwing-headcount-at-the-problem/>. Four tasks
(NumPy with 13 workloads, SQLite 12, SQLGlot 4, Git 7) times six models
(Claude Opus 5.5, Claude Sonnet 5.5, GPT-6.2 Astra, GPT-6.1 Sol, GPT-6
Astra, GPT-6 Luna) at 1, 8, 16 and 32 agents, each with a dollar cost. The
values are the arrays shipped in the article's chart component. The report
downloads that file on every run and compares all 192 values with
`model/data/frontier_headcount.csv`; on the recorded run all 192 matched
(`provenance.source_check` in `summary.json`, with the file's SHA-256).

**What the y axis is.** The median, over a task's workloads, of how much
faster the optimised code runs than the original. One run per point, no
spread published. It is an outcome of a two-hour effort, not a rate of
work, so every law here is fitted to it descriptively.

**Fits (fitted).** Least squares on `log S`. Figure:
`results/model/figures/fits.svg`.

| Law | Parameters | Residual sum (log) | AIC | BIC |
| --- | ---: | ---: | ---: | ---: |
| Amdahl, per curve | 48 | 1.074 | -335.3 | -212.2 |
| USL, per curve | 72 | 0.720 | -325.7 | -141.1 |
| Collision law, joint | 57 | 0.722 | **-355.4** | -209.3 |

The factorised law loses almost nothing against 24 free USL fits (0.722
against 0.720) and has the best AIC. BIC, which charges more per parameter,
prefers plain Amdahl by a small margin. Read this as: the data are
consistent with coherence cost being code times agent, and do not demand
it.

**What is identified (fitted, 95 percent profile intervals).** The scatter
around the fits differs a lot between tasks (log standard deviation of the
USL residuals: NumPy 0.33, SQLite 0.082, SQLGlot 0.040, Git 0.053), so each
curve's intervals use the pooled scatter of its own task.

| Parameter | Identified | Upper bound only | Lower bound only | Not identified |
| --- | ---: | ---: | ---: | ---: |
| `s1` (Amdahl and USL) | 24 of 24 | | | |
| `sigma`, Amdahl | 6 | | 18 | |
| `sigma`, USL | 4 | 1 | 18 | 1 |
| `kappa`, USL | 2 | 22 | | |
| `beta`, `gamma` of the joint fit (9 free) | 1 | 7 | 1 | |

In plain words:

- The single-agent speedup is pinned down everywhere.
- Contention is mostly pinned down only from below: for 18 of 24 curves the
  data cannot rule out `sigma = 1`, a team that adds nothing.
- Coherence is pinned down for two curves, both GPT-6.2 Astra: Git,
  `kappa = 0.0104` (0.0040 to 0.0158), which puts its peak at 4.4 agents;
  and SQLGlot, `kappa = 0.0050` (0.0014 to 0.0086). For the other 22,
  zero coherence cost cannot be ruled out.
- In the joint fit only GPT-6.2 Astra's `beta` is bounded on both sides
  (0.0104, from 0.00003 to 0.025). NumPy's coupling relative to Git,
  `gamma = 3.9`, is bounded only from below (above 1.1); SQLite's and
  SQLGlot's are bounded only from above. The task ordering of `gamma` is
  therefore not established by this data. Four team sizes, one run each,
  cannot carry more.

**Held out (fitted).** Each law is fitted to the points at 1, 8 and 16
agents and asked for 32. Figure: `results/model/figures/held_out.svg`.

| Method | RMSE (log) | Median error | Worst error |
| --- | ---: | ---: | ---: |
| Amdahl | 0.176 | 4.0% | 84.8% |
| USL, per curve | 0.155 | 6.1% | 38.3% |
| Collision law, joint | 0.136 | 4.1% | 38.3% |
| Carry S(16) forward | **0.133** | 4.7% | 65.8% |

The joint law is the best of the three laws, and it is not better than the
naive guess that 32 agents do what 16 did. We report that as it is. With
three training points per curve a three-parameter law has nothing left to
learn from, and pooling across curves (the joint fit) helps only a little.

**Cost per unit of speedup (published costs, arithmetic here).** A median
speedup of 1 means nothing was gained, so the price is taken per unit
gained, `cost / (S - 1)`. Figure: `results/model/figures/cost.svg`.

- Git, Claude Opus 5.5: solo 1.269x for $5.25, which is $19.51 per 1x
  gained. 32 agents: 1.287x for $202.75, $705 per 1x gained. The team added
  1.4 percent of speedup over solo for 38.6 times the cost, which is $10,744
  per extra 1x.
- NumPy, Claude Opus 5.5: solo $5.69 per 1x gained, 32 agents $9.01. The
  team gained 5.17 times the solo speedup for 10.7 times the cost, $9.59 per
  extra 1x.
- NumPy, GPT-6.2 Astra: 32 agents reached 0.55 of the solo speedup for 16.4
  times the cost.
- Of 72 team configurations, 46 beat their own solo run and 13 were cheaper
  per unit gained than their solo run.
- The cheapest configuration per unit gained: NumPy, GPT-6.1 Sol solo
  ($2.04); SQLite, Claude Sonnet 5.5 at 16 agents ($79.40); SQLGlot, GPT-6
  Luna solo ($25.90); Git, Claude Opus 5.5 solo ($19.51).

## Part 4. A prediction that can be checked

**Question.** What speedup does the law predict for the Git task at 8, 16
and 32 agents if ownership is by function instead of by file, given the
measured pair overlap at each grain?

**Assumptions.** (1) Replit's published Git curves are the file-level
regime: their fitted `kappa` is `phi r c_file / 2`. Replit reports that the
Git workloads "all share the same 15 files" and that the best swarms posted
file claims, so file level is the closest description of what happened.
(2) Function-level ownership changes only `c`, so `kappa` is multiplied by
`R = c_function / c_file`, with `phi r` unchanged. (3) Cautious reading:
`sigma` unchanged. Generous reading: `sigma` multiplied by `R` too.

**Inputs.** `c_file` and `c_function` for Git come from the replay
experiment, `results/replay/summary.json`, through the loader
`model/dibs_model/replay.py` (the random-pair overlap if present, else the
two adjacent changes point). Intervals come from a parametric bootstrap that
redraws the four published points with Git's residual scatter and redraws
both overlaps from their measured intervals.

**Status on the recorded run.** The replay summary did not exist yet, so
`results/model/prediction.json` is marked pending and carries a table that is
**conditional on an assumed R**, cautious reading, not a measurement. For
Claude Opus 5.5 on Git (fitted `s1 = 1.268`, `sigma = 0.959`,
`kappa = 0.00067`):

| Assumed R | 8 agents | 16 agents | 32 agents |
| ---: | ---: | ---: | ---: |
| 1.00 (file level, the fit) | 1.309 | 1.305 | 1.292 |
| 0.50 | 1.312 | 1.312 | 1.306 |
| 0.25 | 1.314 | 1.315 | 1.313 |

For GPT-6.2 Astra, the one Git curve with an identified `kappa`, the same
table goes from 1.645, 1.525, 1.308 at `R = 1` to 1.715, 1.659, 1.527 at
`R = 0.5`. Figure: `results/model/figures/prediction.svg`.

Once the replay file lands, rerunning the report replaces the table with
the measured `R`, the bootstrap bands, both readings, and the `phi r` that
the fitted `kappa` implies for the measured `c_file` (`2 kappa / c_file`; a
value far above one task would mean collisions cannot explain the coherence
term at all).

**What would refute it.** The prediction is about a run of the Git task with
function-level ownership at 8, 16 and 32 agents. Under the cautious reading
it says the gain over the file-level curve is small for every model except
GPT-6.2 Astra. A measured median speedup above the generous band would mean
the law puts the Git ceiling in the wrong term: that much of what looks like
contention is in fact collision cost.

**What it does not say.** It does not say Dibs would make Git scale. On this
data the Git curves are flat mainly because `sigma` is near 1, which in
Replit's words is "little for a large team to divide", and no ownership
scheme changes how much divisible work a task has.

## Prior work

This is not the first scaling model for agent teams, and every piece of the
law has a long history.

- Mieczkowski, Collins, Sucholutsky, Velez and Griffiths, "Language Model
  Teams as Distributed Systems", arXiv:2603.12229. Applies Amdahl's law and
  the Universal Scalability Law to teams of one to five LLM agents on three
  coding tasks, finds tightly coupled work slowed by extra agents, and
  observes concurrent writes to the same file.
- Yang, Nie, Chandra, Gannutin, Lin and Chaudhuri, "Co-Coder: Cohesion-aware
  Coder", arXiv:2606.00953. Treats multi-agent orchestration as partitioning
  a dependency graph built by static analysis, with the largest gains on the
  most dependency-dense projects.
- Kim et al., "Towards a Science of Scaling Agent Systems",
  arXiv:2512.08296. An empirical mixed-effects model over 260 agent-system
  configurations with up to nine agents, built on measured coordination
  metrics.
- Cork's Study 7 on scaling to sixteen agents (vendor study, 2026-10-16),
  <https://corkcli.com/benchmarks/study-7-scaling-to-sixteen-agents>. Runs 1
  to 16 Claude Code agents and reports rejected pushes growing roughly with
  the square of the team, with most of the benefit from its landing step.
  The harness is not public.
- The classics underneath: Amdahl (AFIPS 1967); Gunther's Universal
  Scalability Law (arXiv:0808.1431); Kung and Robinson's optimistic
  concurrency control (ACM TODS 1981); Tay's locking model, where conflicts
  grow as `k^2 N / D`; and Gray, Helland, O'Neil and Shasha, "The Dangers of
  Replication and a Solution" (SIGMOD 1996), where reconciliations of
  disconnected work grow with the square of the work done while
  disconnected.

What this page adds is narrow: a coherence term written as a repository
property (pair collision probability at a chosen ownership grain) times an
agent property, a test of that split against all 24 public curves, and a
prediction stated before the measurement that decides it.

## Limits

- **The y axis is not throughput.** It is a median outcome over a handful
  of workloads after two hours. A median can jump when a team covers more
  than half the workloads, which no smooth law models.
- **One run per point.** Replit publishes no run-to-run spread. The only
  noise estimate is the scatter around the fits, which assumes the law is
  right. Intervals are wide and would be wider with honest replication
  noise.
- **Four team sizes.** Gunther recommends at least six points for a USL
  fit. With four, one residual degree of freedom per curve is left, and
  peak team sizes are point estimates with no useful interval except where
  `kappa` is identified.
- **Profile intervals are on grids.** Interval ends are grid points (for
  `sigma`, steps of 0.0125; for `kappa`, a log grid), and they assume a
  Gaussian error on `log S`.
- **The pair-count loss overcounts.** Three agents on one unit are three
  pairs but two rejections. The law is an upper bound on collision loss.
- **Agents are not people.** Collision rates measured on human commit
  history are a stand-in for agent footprints, which may be larger.
- **The prediction assumes Replit's runs were file-level.** They were not
  governed by any ownership rule; file claims were a habit of the best
  swarms. If the real regime was coarser or finer, `R` is measured against
  the wrong baseline.
- **Coherence may not be collisions.** A fitted `kappa` can also come from
  communication cost, a coordinator bottleneck, or repeated failed attempts.
  The implied `phi r = 2 kappa / c_file` is the check: values far above one
  task per collision rule collisions out as the explanation.

## Reproduce

```
cd model
uv sync
uv run pytest                                   # 158 tests: formulas, simulator, fits, loaders
uv run python -m dibs_model.report              # everything in results/model/
uv run python -m dibs_model.report --offline    # without re-reading the chart data online
uv run python -m dibs_model.report --figures-only
```

The report takes several minutes (the profile intervals refit each curve a
few hundred times). The figures are SVG with text kept as text.

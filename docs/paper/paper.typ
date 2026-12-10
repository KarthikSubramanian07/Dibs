// The Coordination Cost of Agent Teams.
// Every number in this file comes from build/numbers.json, written by
// make_inputs.py from the repository's result files. SOURCES.md lists the
// file and field behind each one. Build with docs/paper/build.sh.

#let D = json("build/numbers.json")
#let N = D.numbers
#let T = D.tables
#let n(k) = if k in N { N.at(k) } else { panic("missing number: " + k) }
#let pending(k) = n(k) == "in progress"

#let ink = rgb("#111111")
#let accent = rgb("#d9480f")
#let grey = rgb("#6b6b6b")
#let rule = rgb("#bdbdbd")

#set document(title: "The Coordination Cost of Agent Teams", author: "Karthik Subramanian")
#set page(
  paper: "us-letter",
  margin: (x: 0.7in, top: 0.75in, bottom: 0.8in),
  columns: 2,
  numbering: "1",
  number-align: center,
  footer: context {
    set text(size: 7.5pt, fill: grey, font: "Inter")
    align(center, counter(page).display("1"))
  },
)
#set columns(gutter: 0.25in)
#set text(font: ("Charter", "New Computer Modern"), size: 9.5pt, fill: ink, lang: "en",
  number-type: "lining")
#set par(justify: true, leading: 0.55em, spacing: 0.6em, first-line-indent: 0.9em)
#set math.equation(numbering: "(1)")
#show math.equation: set text(size: 9.5pt)

#set heading(numbering: "1.1")
#show heading.where(level: 1): it => block(above: 1.25em, below: 0.65em, sticky: true, {
  set text(font: "Inter", size: 9.6pt, weight: "bold")
  if it.numbering != none {
    text(fill: accent, counter(heading).display(it.numbering))
    h(0.55em)
  }
  it.body
})
#show heading.where(level: 2): it => block(above: 1em, below: 0.5em, sticky: true, {
  set text(font: "Inter", size: 8.8pt, weight: "semibold")
  if it.numbering != none {
    text(fill: grey, counter(heading).display(it.numbering))
    h(0.5em)
  }
  it.body
})

#show figure.caption: it => {
  set text(size: 8pt)
  set par(justify: true, first-line-indent: 0em)
  text(font: "Inter", weight: "semibold", size: 7.6pt)[#it.supplement #context it.counter.display(it.numbering).]
  h(0.3em)
  it.body
}
#show figure.where(kind: table): set figure.caption(position: top)
#set figure(gap: 0.6em)
#show figure: set block(above: 1em, below: 1em)
#show table: set text(size: 7.7pt, number-width: "tabular")
#show raw: set text(font: ("Menlo", "DejaVu Sans Mono"), size: 0.92em)
#show link: set text(fill: ink)
#show ref: it => text(fill: ink, it)
#set list(indent: 0.4em, body-indent: 0.5em, spacing: 0.5em)
#set enum(indent: 0.4em, body-indent: 0.5em, spacing: 0.5em)

// A three-rule table: rules above and below the header and at the end.
#let rtable(columns: auto, align: auto, header: (), ..rows) = table(
  columns: columns,
  align: align,
  stroke: none,
  inset: (x: 3.2pt, y: 2.4pt),
  table.hline(stroke: 0.7pt + ink),
  table.header(..header.map(h => text(weight: "bold", h))),
  table.hline(stroke: 0.4pt + ink),
  ..rows,
  table.hline(stroke: 0.7pt + ink),
)
#let note(body) = text(size: 7.4pt, fill: grey, body)

// ---------------------------------------------------------------------------
// Title
// ---------------------------------------------------------------------------

#place(top + center, float: true, scope: "parent", clearance: 1.8em, {
  set par(first-line-indent: 0em, justify: false)
  align(center, {
    text(font: "Inter", size: 17pt, weight: "bold", tracking: -0.2pt)[The Coordination Cost of Agent Teams]
    v(0.25em)
    text(font: "Inter", size: 11pt, weight: "regular", fill: grey)[What a Codebase's History Can and Cannot Tell You, and a Protocol for the Rest]
    v(0.9em)
    text(size: 10.5pt)[Karthik Subramanian]
    v(0.1em)
    text(size: 9pt, fill: grey)[University of California, Berkeley]
    v(0.1em)
    text(size: 8.5pt, font: ("Menlo", "DejaVu Sans Mono"), fill: grey)[github.com/KarthikSubramanian07/Dibs]
  })
  v(1.1em)
  align(left, block(width: 100%, inset: (x: 0.55in), {
    set par(justify: true)
    set text(size: 9pt)
    text(font: "Inter", weight: "bold", size: 8pt, fill: accent)[ABSTRACT]
    h(0.6em)
    [A public benchmark gave teams of #n("pub.size.min") to #n("pub.size.max") coding agents the same optimization tasks. On NumPy, #n("pub.opus.name") went from #n("pub.numpy.opus.1.speedup")x with one agent to #n("pub.numpy.opus.32.speedup")x with 32. On Git it went from #n("pub.git.opus.1.speedup")x to #n("pub.git.opus.32.speedup")x while the bill rose from #n("pub.git.opus.1.cost") to #n("pub.git.opus.32.cost"). I first ask whether a repository's history explains the gap. From each history I measure the chance that two changes merged next to each other touch the same file or function, and turn it into a lower bound on how many agents can work before some two collide (a _headcount_). The answer is no: NumPy and Git have nearly the same pair overlap (#n("fleet.numpy.q_file") and #n("fleet.git.q_file") by file) and the same headcount by file, #n("fleet.git.n50_file"). History measures how a codebase absorbs independent work; it does not see how a benchmark task concentrates its workloads, and a test of that second hypothesis, with its predicted order committed first, is #if n("ts.status") == "done" [reported here] else [in progress]. Across #n("fleet.repos_in_table") repositories the headcount at even odds is #n("fleet.n50_file.min") to #n("fleet.n50_file.max") by file, and the hottest unit at function grain is a whole file the parser cannot split in #if n("fleet.hot_fn_wholefile") == n("fleet.repos_in_table") [every one of them] else [#n("fleet.hot_fn_wholefile") of them]. I fit speedup models to the #n("pub.points") published points; on held-out 32-agent points none beats carrying the 16-agent value forward. For the part history cannot fix, I describe a protocol (leased claims on functions, a gate that checks before the trunk moves, signed receipts), model-check its core in TLA+, and replay #n("rep.files.replayed") Git file merges through four engines: on the #n("rep.git_conflict.files") files Git could not merge, Mergiraf merges #n("rep.git_conflict.mergiraf.clean.pct") cleanly, weave #n("rep.git_conflict.weave.clean.pct") and my entity merge #n("rep.git_conflict.dibs.clean.pct"). A first run of a pre-registered live experiment, one seed per cell, is #if pending("collide.status") [in progress] else [reported against its predictions].]
  }))
})

// ---------------------------------------------------------------------------

= Introduction

Replit's Frontier team published a study of agent teams on four optimization tasks @replit2026. Six models worked in teams of #n("pub.sizes") agents, and the article plots the median speedup of the optimized code over the original for each team. "How the swarm divides the work and integrates branches is left entirely to the agents." I use the #n("pub.points") points behind the chart @replitchart; on #n("model.source_check.date") I checked all #n("model.source_check.values") values I copied against the published chart module and found #n("model.source_check.mismatches") mismatches.

Two tasks frame this paper (@fig-published). On NumPy (#n("pub.numpy.workloads") workloads), #n("pub.opus.name") scales: #n("pub.numpy.opus.1.speedup")x alone, #n("pub.numpy.opus.32.speedup")x with 32 agents. On Git (#n("pub.git.workloads") workloads), it does not: #n("pub.git.opus.1.speedup")x alone for #n("pub.git.opus.1.cost"), #n("pub.git.opus.32.speedup")x with 32 agents for #n("pub.git.opus.32.cost"). The authors give the reason: "Git was the exception because its workloads all share the same #n("ext.git.files") files, leaving little for a large team to divide" @replit2026. They do not report merge conflicts, and I do not claim conflicts caused the flat curve. They also observe that swarms "performed best when each worker owned a distinct workload, file, or code area and said so publicly" @replit2026.

#figure(
  image("build/fig_published.svg", width: 100%),
  caption: [Published median speedup against team size @replitchart. #n("pub.opus.name") in color, the other models in grey. NumPy keeps gaining; Git does not.],
) <fig-published>

The authors' explanation is about the task, not the repository. A natural alternative is about the repository: perhaps some codebases are simply more tangled than others, and the tangle is visible in their history. This paper tests that alternative and finds it does not explain the gap. It then asks what is left for a coordination protocol to do, and what that protocol can and cannot be shown to do.

*Contributions.*
+ A _headcount_ for a codebase: a closed form from one measured quantity, the chance that two concurrent changes touch the same unit, with an argument that it is a lower bound for independent work (§3). I report it for every repository a replay fleet returned.
+ A negative result: whole-history overlap is nearly the same for NumPy and Git, so it cannot explain why teams scale on one and not the other (§3.5). A separate test of the task-surface hypothesis, with its prediction committed first, is #if n("ts.status") == "done" [reported] else [in progress].
+ Speedup models with a collision term, fitted to the published points and tested on held-out 32-agent points, including the result that a naive baseline does as well (§2).
+ A coordination protocol with claims on syntactic entities, a verifying gate and signed receipts, with the core model-checked (§4), and a replay of real merges through four merge engines, with outcome columns defined so that a clean merge is not mistaken for a correct one (§5).
+ The design and first run of a live experiment whose predictions were committed to the public repository before any model-driven run (§6).

I do not show that the protocol raises Replit's Git curve. My own model predicts it mostly will not (§2.4, §7).

= Collision model and speedup models

== Pairs, not agents

Let each change have a _footprint_: the set of units it modifies. A unit is a file, or at finer grain a syntactic entity such as a function. Throughout, a *collision* means two changes in flight at the same time touching the same unit. It is not a merge conflict. Of the #n("rep.ov.grammar") replayed Git files with a grammar (§5), both sides of the merge changed the same entity in #n("rep.ov.overlap"), and Git merged #n("rep.ov.overlap_clean") of those (#n("rep.ov.overlap_clean.pct")) without a conflict. A collision is contention: the chance that one agent's work must be redone, rebased or waited for. Let $q$ be the probability that the footprints of two changes in flight at the same time share a unit. With $n$ agents there are $binom(n, 2)$ pairs, so the expected number of colliding pairs is
$ EE[C_n] = q binom(n, 2). $ <eq-pairs>
If footprints hold about $k$ units drawn with popularity $p_u$, two footprints share $k^2 sum_u p_u^2 = k^2 slash m_"eff"$ units on average, and a Poisson approximation @arratia1989 gives $q approx 1 - e^(-k^2 slash m_"eff")$. The effective number of units $m_"eff" = 1 slash sum_u p_u^2$ is what hot spots shrink: Git has #n("fleet.git.units_file") files but an effective file count of #n("fleet.git.meff_file") in the fleet's measurement. Moving from files to functions changes $q$ by a ratio $R = q_"fn" slash q_"file"$. For Git, $R =$ #n("cap.git.R") from adjacent merges, which §3 defines.

== A speedup model with a collision term

The Universal Scalability Law (USL) @gunther2008, which Mieczkowski et al. have already applied to teams of language-model agents @mieczkowski2026, writes speedup as
$ S(n) = (s_1 n) / (1 + sigma (n - 1) + kappa n (n - 1)). $ <eq-usl>
Its $kappa$ term grows with the number of pairs, as @eq-pairs does. Suppose each colliding pair costs a redo of $r$ task units, and a share $phi$ of that redo stalls the team while the rest only lengthens one agent's work. Then $kappa = phi r q slash 2$ and $sigma = sigma_0 + (1 - phi) r q slash 2$, and the team peaks at $N^* = sqrt((1 - sigma) slash kappa)$. The point of the reading is that the coherence term has a measurable input, $q$, which ownership at a finer grain changes.

== Fits to the published points

I fit three models to all #n("pub.points") points in log space: Amdahl per curve, USL per curve, and a joint collision model in which $kappa_(t,m) = beta_m gamma_t$ for task $t$ and model $m$, with $gamma_"git" = 1$ (@tab-fit). The joint collision model has the best AIC; Amdahl has the best BIC. Neither margin settles much.

#figure(
  rtable(
    columns: (1fr, auto, auto, auto, auto),
    align: (left, right, right, right, right),
    header: ([Model], [Params], [RSS], [AIC], [BIC]),
    ..T.comparison.map(r => (r.law, r.params, r.rss, r.aic, r.bic)).flatten(),
  ),
  caption: [Fits to the #n("pub.points") published points (residuals of log speedup).],
) <tab-fit>

The stronger test is prediction. I refit each model on team sizes up to #n("pub.size.second") and predict #n("pub.size.max") (@tab-heldout). Carrying the #n("pub.size.second")-agent value forward has the lowest RMSE, #n("model.ho.carry_forward.rmse") against #n("model.ho.collision.rmse") for the collision model. The collision model has a smaller worst error than carry-forward (#n("model.ho.collision.worst") against #n("model.ho.carry_forward.worst")), but on this data no model beats doing nothing.

#figure(
  rtable(
    columns: (1fr, auto, auto, auto),
    align: (left, right, right, right),
    header: ([Method], [RMSE (log)], [Median], [Worst]),
    ..T.held_out.map(r => (r.method, r.rmse, r.median, r.worst)).flatten(),
  ),
  caption: [Held-out test: fit on #n("pub.size.min") to #n("pub.size.second") agents, predict #n("pub.size.max"). Median and worst are absolute percentage errors.],
) <tab-heldout>

The curves also say little about $kappa$ itself. Its 95% interval is bounded away from zero and infinity on only #n("model.id.kappa.identified") of #n("pub.curves") per-curve fits; on #n("model.id.kappa.upper") it has an upper bound only. Of the joint model's #n("model.id.bg.total") coupling parameters, #n("model.id.bg.identified") is identified. Where $kappa$ is identified it is informative: for Git with the strongest single-agent model in the data, $kappa =$ #n("fit.git.astra62.kappa") (#n("fit.git.astra62.kappa.lo") to #n("fit.git.astra62.kappa.hi")), which puts the peak near #n("fit.git.astra62.peak") agents. For Git with Opus, $sigma =$ #n("fit.git.opus.sigma") (lower bound #n("fit.git.opus.sigma.lo")) and $kappa$ has only an upper bound, #n("fit.git.opus.kappa.hi"): the flat curve is explained by contention, and the data cannot place any of it in coherence.

*Cost.* Define dollars per unit of gain as cost divided by $S - 1$. Git with Opus costs #n("cost.git.opus.solo_per_x") per unit alone and #n("cost.git.opus.32_per_x") at 32 agents, where the extra speedup over one agent is #n("cost.git.opus.gain") for #n("cost.git.opus.costx") times the spend; each further unit bought by going from 1 to 32 agents costs #n("cost.git.opus.marginal"). Across all #n("cost.configs") team configurations, #n("cost.beat_solo") beat their own solo speedup and #n("cost.cheaper") were cheaper per unit of gain than solo.

== What function-level ownership would predict

Assume the published Git curves are the file-level regime, that ownership by function multiplies $kappa$ by $R$, and that it leaves $r$ and $phi$ alone. $sigma$ is the open question: a _cautious_ reading keeps it fixed, a _generous_ reading multiplies it by $R$ too. A speedup curve cannot tell these apart. For Opus on Git at 32 agents the model gives #n("pred.git.opus.file.32")x at file level, #n("pred.git.opus.function_cautious.32")x cautious (#n("pred.git.opus.function_cautious.32.lo") to #n("pred.git.opus.function_cautious.32.hi")) and #n("pred.git.opus.function_generous.32")x generous (#n("pred.git.opus.function_generous.32.lo") to #n("pred.git.opus.function_generous.32.hi")), from #n("pred.draws") parameter draws. With random rather than adjacent pairs, $R$ falls to #n("pred.R.random"). These are model outputs, not measurements. The cautious number is the one I expect: Opus's Git curve has almost no coherence term for ownership to remove.

= What history can tell: agent capacity

== Definition

If the $binom(N, 2)$ pairs collided independently, each with probability $q$, the chance that some pair collides would be
$ P_"any" (N) = 1 - (1 - q)^binom(N, 2). $ <eq-any>
The *headcount* at tolerance $theta$ is the largest $N$ with $P_"any" (N) <= theta$. Solving @eq-any,
$ H_theta = floor((1 + sqrt(1 + 8 M)) / 2), quad M = ln(1 - theta) / ln(1 - q). $ <eq-headcount>
I report $theta = 50%$ (a collision becomes more likely than not) and $theta = 10%$. A shared unit is contention, not a failed merge: two agents in one function may still merge cleanly, or one may wait.

== Why it is a lower bound

Let $x_(a,u) in {0, 1}$ say that agent $a$ touches unit $u$, and suppose the $x_(a,u)$ are independent. The event "agents $a$ and $b$ share no unit" is decreasing in $x$: touching more units can only break it. By Harris's inequality @harris1960, decreasing events are positively correlated, so
$ P("no pair collides") & >= product_(a < b) P(a "and" b "share none") \
  & = (1 - q)^binom(N, 2). $
@eq-any therefore overstates the chance of a collision, and $H_theta$ understates the true headcount. Real footprints are not independent unit by unit (a change to `cache.h` tends to touch `Makefile` too), so I do not claim the bound as a theorem for them. I check it instead. On Git, the measured chance of a collision among $n$ consecutive changes is at or below @eq-any at every window size I measured (#n("cap.git.window_sizes")) at both grains: #if n("cap.git.windows_below") == "yes" [it holds] else [it does *not* hold everywhere], as @fig-windows shows.

== Measuring $q$ from history

I treat each first-parent merge on a repository's mainline as one _topic_: a unit of work by one contributor, landed as one merge. Two topics merged one after the other were the closest thing the history has to two agents working at once, so $q$ is the share of adjacent pairs whose footprints overlap, with a 95% bootstrap interval (#n("rep.boot.reps") resamples). The function-grain footprint comes from a tree-sitter parse of both sides of every changed file; a file with no grammar, or one the parser cannot split, counts as one whole-file unit. That fallback can only raise $q_"fn"$.

*Git.* Over #n("cap.git.topics") topics from #n("cap.git.span"), $q_"file" =$ #n("cap.git.file.q") (#n("cap.git.file.q.lo") to #n("cap.git.file.q.hi")) and $q_"fn" =$ #n("cap.git.function.q") (#n("cap.git.function.q.lo") to #n("cap.git.function.q.hi")). Mean footprints are #n("cap.git.file.footprint") files and #n("cap.git.function.footprint") entities, over #n("cap.git.file.units") files and #n("cap.git.function.units") entities. The headcount at 50% is #n("cap.git.file.n50") by file and #n("cap.git.function.n50") by function (#n("cap.git.function.n50.range") over the interval); at 10% it is #n("cap.git.file.n10") at both grains. At 32 agents @eq-pairs expects #n("cap.git.file.pairs32") colliding pairs by file and #n("cap.git.function.pairs32") by function. Pairs drawn at random from the whole history overlap less (#n("cap.git.file.random_q") and #n("cap.git.function.random_q")), which would raise the headcount to #n("cap.git.file.random_n50") and #n("cap.git.function.random_n50")\; adjacent pairs are the honest stand-in for concurrency, so I report those. Measured directly, eight consecutive Git topics collide #n("cap.git.file.window8") of the time by file and #n("cap.git.function.window8") by function, against #n("cap.git.file.closed8") and #n("cap.git.function.closed8") from @eq-any. The measured windows put the 50% crossing between #n("cap.git.file.measured50.lo") and #n("cap.git.file.measured50.hi") topics by file and between #n("cap.git.function.measured50.lo") and #n("cap.git.function.measured50.hi") by function.

#figure(
  image("build/fig_windows.svg", width: 100%),
  caption: [Git: chance that among $n$ consecutive mainline topics some two touch the same file (black) or function (color), with 95% bootstrap intervals, against @eq-any evaluated at the measured pair rate $q$ (dashed). The two agree at $n = 2$ by construction; above it the closed form overstates, as a lower bound on headcount should.],
) <fig-windows>

== Every repository the fleet returned

#if pending("fleet.status") [
  The replay fleet that extends this measurement to other repositories is in progress; no results from it are reported here.
] else [
  A GitHub Actions workflow (#raw(n("fleet.workflow"))) ran the same measurement on #n("fleet.repos_listed") public repositories. It replayed #n("fleet.repos_replayed"). It dropped #n("fleet.repos_dropped") that have fewer than #n("fleet.min_merges") two-parent merges in their history: such projects have too few merge commits for this method to read. A likely reason, which I did not check per project, is that they land work by squash or rebase. For #n("fleet.repos_counted_only") more, the run counted the merges but has not yet replayed them, and #n("fleet.repos_failed") failed; `results/replay/fleet/summary.json` lists every repository with its status. @tab-fleet gives the result for every repository that was replayed.#if n("fleet.partial") != "0" [ Of these, #n("fleet.partial") #if n("fleet.partial") == "1" [covers] else [cover] only part of the history, as the table marks: #T.capacity.filter(r => not r.whole).map(r => [#r.repo: "#r.note"]).join("; ")]

  Three things stand out. The headcount at 50% is small everywhere: #n("fleet.n50_file.min") to #n("fleet.n50_file.max") by file, #n("fleet.n50_fn.min") to #n("fleet.n50_fn.max") by function. Function grain helps most where code files are the hot spots: in redis, $q$ falls from #n("fleet.redis.q_file") to #n("fleet.redis.q_fn"). And in #n("fleet.hot_fn_wholefile") of #n("fleet.repos_in_table") repositories the hottest unit at function grain is a whole file the parser could not split: a build file, a dependency list, a changelog. In CPython, #n("fleet.cpython.hot") is touched by #n("fleet.cpython.hot_share") of topics; in pandas, #n("fleet.pandas.hot") by #n("fleet.pandas.hot_share"). In SQLite's Git mirror every topic touches #n("fleet.sqlite.manifest"), which look like bookkeeping files of the mirror and not code (I did not confirm how they are produced), so its headcount of #n("fleet.sqlite.n50_file") measures bookkeeping, not code. Claims on functions cannot help with such files. Generating them at landing time instead of editing them by hand would; that is a design direction, not something I tested.
]

#if not pending("fleet.status") [
  #figure(
    placement: top,
    scope: "parent",
    rtable(
      columns: (auto, auto, auto, auto, auto, auto, auto, 1fr),
      align: (left, right, right, right, center, right, center, left),
      header: ([Repository], [Topics], [Merges extracted], [$q$ file], [$H_(50%)$ file], [$q$ function], [$H_(50%)$ fn], [Hottest file (share of topics)]),
      ..T.capacity.map(r => (
        if r.whole { r.repo } else [#r.repo#super[p]], r.topics, r.merges, r.q_file, r.n50_file, r.q_fn, r.n50_fn,
        [#raw(r.hot) (#r.hot_share)],
      )).flatten(),
    ),
    caption: [Headcount for every repository the fleet replayed (workflow run #link(n("fleet.run"))[#n("fleet.run").split("/").last()]). Topics are mainline merges used for $q$; merges extracted are two-parent merges read out of the full history. #super[p] marks a row that covers part of the history only. Sorted by file-level $q$.],
  ) <tab-fleet>
]

== What history cannot tell

If history explained the published gap, NumPy should look roomier than Git. It does not (@tab-numpygit). By file, the two have nearly the same pair overlap and the same headcount; by function NumPy's headcount is one agent higher. Yet at 32 agents Opus reaches #n("cost.numpy.opus.gainx") times its solo speedup on NumPy and #n("cost.git.opus.gainx") times on Git. Whole-history overlap is a property of how people have changed a codebase over decades. It says nothing about how a particular task spreads its workloads over that codebase, and the benchmark's own explanation is exactly that: the Git workloads "all share the same #n("ext.git.files") files" @replit2026. I take this as a negative result for the history-only measure. It bounds what a codebase can absorb from independent work, which is useful for planning a team, but it does not predict which benchmark tasks will scale.

#figure(
  rtable(
    columns: (1fr, auto, auto),
    align: (left, right, right),
    header: ([], [NumPy], [Git]),
    [Pair overlap, file], n("fleet.numpy.q_file"), n("fleet.git.q_file"),
    [Pair overlap, function], n("fleet.numpy.q_fn"), n("fleet.git.q_fn"),
    [Headcount at 50%, file], n("fleet.numpy.n50_file"), n("fleet.git.n50_file"),
    [Headcount at 50%, function], n("fleet.numpy.n50_fn"), n("fleet.git.n50_fn"),
    [Opus speedup at 32 agents over solo], [#n("cost.numpy.opus.gainx")x], [#n("cost.git.opus.gainx")x],
  ),
  caption: [Whole-history overlap does not separate the task that scales from the one that does not. Gains are from the published points.],
) <tab-numpygit>

== The task's own surface

The alternative hypothesis is that what matters is the overlap of a task's workloads on the code a team may edit. A separate analysis computes that overlap for all four of the benchmark's tasks, with the predicted order of the tasks committed to the public repository before any overlap was computed (`results/tasksurface/prereg.json`). #if n("ts.status") == "done" [Its verdict is: #n("ts.verdict"). The full result is in `results/tasksurface/summary.json`.] else [*Status: in progress.* No result from it is reported here.]

= Protocol

The system, Dibs, is a Rust core (`dibs`) that parses code into entities with tree-sitter, and a Go coordinator (`simon`) that holds claims and runs the gate. The protocol is written down in `docs/PROTOCOL.md`; I summarize its parts that matter here.

*Entities.* An entity id is `path#kind:name`, for example `diff.c#function:diff_flush`. A file with no grammar is the single entity `path#file:*`, and a claim on it conflicts with every claim inside the file.

*Claims.* An agent claims a set of entities, all or nothing, with an intent string. A claim is a lease (#n("proto.lease_s") s by default), renewed by any request from its holder, so a dead agent cannot block the team. A denied request names the holders, their intent, when each lease runs out, and up to #n("proto.suggestions") free entities nearby, so the agent can work elsewhere; it may also join a first-in, first-out queue. An editor hook blocks edits to entities the agent does not hold. The hook is a courtesy: the gate must be safe without it.

*Gate.* The coordinator lands one change at a time, in order. (1) _Claims_: every entity in the change's footprint must be held by the agent. (2) _Freshness_: each footprint entity must be unchanged on the trunk since the agent's base, or the landing is rejected as stale. (3) _Merge_: an entity-level three-way merge onto the trunk. (4) _Check_: the project's check command runs on the merged tree with a time limit. (5) _Advance_: the trunk moves by compare-and-swap, a receipt is issued, and the claims are released.

*Receipts.* Every landing and rejection produces a receipt in canonical JSON (integers only; money in micro-dollars), hashed with BLAKE3, chained to the previous receipt's hash and signed with Ed25519. A receipt records who changed which entities, against which base, whether the check passed, and what it cost.

== What was model checked

A TLA+ model of claims and the gate (`spec/tla/Dibs.tla`) was checked with TLC (tools release #n("tla.release")) in #n("tla.count") configurations (@tab-tla in @app-tla); #n("tla.all_ok"). The four promises are invariants: _Exclusive_ (no two agents hold one entity), _Claimed_ (every receipt shows the agent held every entity it changed when the trunk advanced), _Green_ (every receipt shows a passed check) and _Live_ (a crashed agent's claims are eventually released), plus _NoLostUpdate_ (a landing never replaces a version its author did not see). The correct model passes with the edit hook and without it (#n("tla.NoHook.distinct") distinct states), so the gate alone protects the trunk. Each broken model removes one safeguard and TLC prints the shortest run that does damage. Live holds only under two fairness assumptions: the lease timer of a crashed holder fires, and the gate finishes what it starts, which in the real system rests on the check's time limit.



The model found a real design flaw. If a lease may expire while its holder's landing is inside the gate, another agent can claim and change the entity in between, and Claimed breaks (Broken_UnpinnedLease, a counterexample of #n("tla.unpinned.trace") states). Leases are therefore pinned during a landing. This is the hazard fencing tokens address in distributed locking @kleppmann2016.

*Not checked.* The model is small: at most #n("tla.max_agents") agents, #n("tla.max_entities") entities and #n("tla.max_landings") landings. It treats the merge, the footprint computation and the check as correct black boxes, uses no clocks, has no file-level claims or queues, and has no coordinator crashes, dishonest agents or receipts. It shows nothing about starvation, and nothing about sizes beyond those listed.

= Merge replay

Claims prevent overlap; a merge engine resolves overlap after the fact. To see how much resolution alone can do, I replayed Git's own history through four engines: `git merge-tree` (Git #n("rep.git.gitversion")), Mergiraf @mergiraf, weave @weave, and the entity merge in Dibs.

*Corpus.* Git at commit #raw(n("rep.git.head")) has #n("rep.git.records") two-parent merges, #n("rep.git.conflicted_merges") of which Git reports as conflicted today. #n("rep.git.both_changed") merges change at least one file on both sides, #n("rep.files.total") such files in all. I replayed #n("rep.files.replayed") of them and skipped #n("rep.files.skip.multibase") in merges with several merge bases (a recursive merge would need a synthetic base), #n("rep.files.skip.deleted") deleted on one side and #n("rep.files.skip.link") symbolic links or submodules. On every replayed file `git merge-tree` reproduces the verdict recorded in the corpus (#n("rep.files.agree") agree, #n("rep.files.disagree") disagree).

*Outcomes.* For each file and engine: _clean_ means the engine wrote a file without conflict; _matches_ means clean and byte-equal, once all whitespace is removed, to the file the maintainer committed; _differs_ means clean but not equal, which is either a wrong merge or a different valid one, and the replay cannot tell which; _conflict_ means the engine reported a conflict; _error_ means it crashed or timed out. Git and Dibs ran on every file. Mergiraf and weave ran on every file Git reported as conflicted and on a seeded #n("rep.clean_rate") sample of the files Git merged cleanly.

#figure(
  rtable(
    columns: (1fr, auto, auto, auto, auto, auto),
    align: (left, right, right, right, right, right),
    header: ([Engine], [Clean], [Matches], [Differs], [Conflict], [Error]),
    ..("git", "mergiraf", "weave", "dibs").map(e => {
      let r = T.engines.find(x => x.scope == "git_conflict" and x.engine == e)
      let name = (git: "git", mergiraf: "Mergiraf", weave: "weave", dibs: "Dibs").at(e)
      (name, n("rep.git_conflict." + e + ".clean"), n("rep.git_conflict." + e + ".match"),
       n("rep.git_conflict." + e + ".differ"), n("rep.git_conflict." + e + ".conflict"),
       n("rep.git_conflict." + e + ".error"))
    }).flatten(),
  ),
  caption: [The #n("rep.git_conflict.files") files of Git's history that Git could not merge.],
) <tab-engines>

#figure(
  image("build/fig_engines.svg", width: 100%),
  caption: [@tab-engines as shares. Errors (weave only) are the small black segment.],
) <fig-engines>

*Results.* @tab-engines and @fig-engines give the files Git could not merge. Mergiraf resolves the most, #n("rep.git_conflict.mergiraf.clean.pct") (#n("rep.git_conflict.mergiraf.match") matching), then weave #n("rep.git_conflict.weave.clean.pct") (#n("rep.git_conflict.weave.match")), then Dibs #n("rep.git_conflict.dibs.clean.pct") (#n("rep.git_conflict.dibs.match")). On the #n("rep.git_clean_sample.files") sampled files Git merged cleanly, Git, Mergiraf and Dibs are clean on all and match on #n("rep.git_clean_sample.dibs.match")\; weave reports #n("rep.git_clean_sample.weave.conflict") conflicts there. Over all #n("rep.files.replayed") files, Dibs reports a conflict on #n("rep.dibs.loss") that Git merged cleanly. For whole merges, of #n("rep.m.conflicted") Git-conflicted merges Dibs resolves every file in #n("rep.m.dibs") (#n("rep.m.dibs.ws") matching); on the #n("rep.m.sub") where every engine ran on every file, Mergiraf resolves #n("rep.m.mergiraf") (#n("rep.m.mergiraf.ws")) and weave #n("rep.m.weave") (#n("rep.m.weave.ws")). Median time per file is #n("rep.ms.git") ms for Git, #n("rep.ms.mergiraf") for Mergiraf, #n("rep.ms.weave") for weave and #n("rep.ms.dibs") for Dibs (p99 #n("rep.ms.dibs.p99") ms).

*Why entity merge resolves so little.* Of the #n("rep.ov.conflict") Git-conflicted files that have a grammar, #n("rep.ov.with") (#n("rep.ov.with.pct")) have both sides change at least one same entity. An entity-level merge cannot resolve those by construction; on the #n("rep.ov.without") without such overlap, Dibs merged #n("rep.ov.without.dibs"). Mergiraf works on syntax-tree nodes below the entity, which is why it resolves more. The fact I take from this is the overlap rate itself: when two changes collide in Git's history, they almost always collide inside the same function. That is the case claims are built to prevent and the case a merge at entity grain cannot fix.

#if not pending("fleet.status") [
  *Across the fleet.* The fleet replayed #n("fleet.engine_merges") sampled merges across #n("fleet.repos_replayed") repositories, holding #n("fleet.conflicted_files") files Git reported as conflicted. There Mergiraf is clean on #n("fleet.eng.mergiraf.clean.pct"), weave on #n("fleet.eng.weave.clean.pct") and Dibs on #n("fleet.eng.dibs.clean.pct"). #if n("fleet.order_same") == "yes" [The order is the same as on Git.] else [The order differs from Git's.] Two repositories, #n("fleet.conflict_top"), supply #n("fleet.conflict_top.share") of these files, so the pooled shares mostly describe them.
]

= A pre-registered live experiment: first run

This section reports the design and the first run of a pre-registered experiment, with one seed per cell. One seed is one sample: a single cell cannot confirm or refute a number, and the pre-registration says so ("A single cell cannot refute a size; the directions are the test").

*Design.* A lab repository holds Git's `xdiff` with #n("prereg.history.file.units") editable files. Teams of #n("prereg.sizes") Claude Code agents get a task that paraphrases the Git workload of the benchmark. Four arms: _none_ (plain Git; agents coordinate however they like), _claims_ (claims and the edit hook, no gate), _gate_ (the gate, no claims) and _both_. One seed per cell. The harness records conflicts, rejected landings by reason, a trunk broken by a merge that later fails the check, wasted spend (the whole spend of agents with nothing on the trunk at the end) and blocked time (from a denied claim to that agent's next grant).

*Predictions.* Before any run that used a model, I wrote the model's predictions to `results/model/prereg.json` and committed it alone as #n("prereg.commit") (#n("prereg.commit_time")), pushed to the public repository at #n("prereg.push_time"). The model's input was the lab's own hot spots: with agents weighting files and functions as Git's history does, two agents share a file with probability #n("prereg.history.file.q") and a function with probability #n("prereg.history.function.q") (over #n("prereg.history.function.units") function units). @tab-prereg gives each prediction's direction and the outcome that would count against it, verbatim. The last row is the one most likely to disappoint: the model predicts no speedup from coordination on this task.

#if pending("collide.status") [
  *Status: in progress.* No cell of the experiment is reported in this version of the paper. When the runs finish, `results/collide/summary.json` and `results/collide/vs_prereg.json` will hold every cell and a verdict per prediction (held, failed or inconclusive), and this section is rebuilt from them.
] else [
  *Results.* Status: #n("collide.status"). @tab-cells gives every cell as recorded, simulated cells excluded; @tab-verdicts gives each prediction's verdict as computed by `experiments/collide/harness/collide/vs_prereg.py`.

  #figure(
    rtable(
      columns: (auto, auto, auto, auto, auto, auto, auto, auto),
      align: (left, right, right, right, right, right, right, right),
      header: ([Arm], [$N$], [Conflicts], [Rejected], [Broken], [Wasted], [Blocked], [Spent]),
      ..T.collide_cells.map(r => (r.arm + if r.aborted != "" [ (aborted)] else [], r.agents, r.conflicts, r.rejected, r.broken, r.wasted, r.blocked, r.spent)).flatten(),
    ),
    caption: [Live cells, one seed each.],
  ) <tab-cells>

  #figure(
    rtable(
      columns: (1fr, auto),
      align: (left, left),
      header: ([Prediction], [Verdict]),
      ..T.collide_verdicts.map(r => (r.metric, r.verdict)).flatten(),
    ),
    caption: [Verdicts against the pre-registered rules.],
  ) <tab-verdicts>
]

#figure(
  placement: top,
  scope: "parent",
  {
    set par(justify: false)
    rtable(
      columns: (auto, 1fr, 1fr),
      align: (left, left, left),
      header: ([Metric], [Predicted direction], [Counts against the model]),
      ..T.prereg.map(r => (r.metric, r.direction, r.against)).flatten(),
    )
  },
  caption: [The #n("prereg.count") pre-registered predictions, quoted from `results/model/prereg.json` (commit #n("prereg.commit")). "none", "claims", "gate" and "both" are the arms; $N$ is team size.],
) <tab-prereg>

= Threats and limits

*Derived against measured.* The measured quantities are: the published points (copied and checked against their source), the pair overlap rates and collision windows from history, the merge outcomes, and the model-checking results. The headcounts, the speedup fits and the function-level predictions are derived from those by formulas stated above. A headcount is a model quantity, not a team size anyone observed.

*History is a proxy for agents.* Adjacent topics on a mainline were written by different people over days, on whatever they chose. Agents given one task converge: in the lab, the model's two-agent file overlap is #n("prereg.history.file.q"), against #n("cap.git.file.q") in Git's history, and it rises to #n("prereg.hot_path.file.q") if agents all chase the profile's hot path. Headcounts from history are therefore optimistic for a team on one task, even though they are lower bounds for independent work.

*Footprint size differs between the two models.* The headcounts use the footprints history actually has: a mean Git topic touches #n("cap.git.file.footprint") files and #n("cap.git.function.footprint") entities. The pre-registered prediction assumes each agent lands one change of #n("prereg.footprint.files") files and #n("prereg.footprint.functions") functions. Both choices are stated where they are used, but numbers from one model should not be carried into the other: $q$ grows roughly with the square of footprint size.

*Samples and caps.* The engine replay on Git is complete for the files it covers, but Mergiraf and weave saw only a #n("rep.clean_rate") sample of Git-clean files. The fleet replayed a seeded sample of at most #n("fleet.engine_sample_max") merges per repository through the engines (#n("fleet.engine_merges") in all). Dropping the #n("rep.sens.dropped") Git topics with the largest footprints moves the pair rates to #n("rep.sens.file.q") and #n("rep.sens.function.q")\; the headline uses all topics.

*Excluded merges.* #n("rep.files.skip.multibase") both-changed files sit in merges with several merge bases and were not replayed. That is more than the number replayed. The engines may behave differently on them.

*Parser fallbacks.* In Git, #n("rep.whole_file") of #n("rep.file_changes") file changes fell back to a whole-file unit because the file had no grammar or did not parse. The function-grain $q$ is an upper bound on what a perfect parser would give, and the fleet shows the hottest units are exactly these files.

*Small N and one source of truth.* The published data is one median per point; the article reports neither run counts nor variance, so the fits weight every point equally. $kappa$ is identified on #n("model.id.kappa.identified") of #n("pub.curves") curves. The held-out test has #n("pub.curves") points. The live experiment is a first run: one seed per cell, two team sizes, one model family and one task.

*No claimable benchmark score.* The benchmark's official judge reports a score as claimable only on its reference machine, and it refuses to start on a host with fewer than #n("bench.cpus_needed") logical CPUs; the free CI runner available to me has #n("bench.cpus_runner"). Runs of the unmodified judge inside a larger virtual machine on that runner give correctness verdicts that carry over, and timings that do not. I report no benchmark score or timing in this paper (`experiments/bench/README.md`).

*Lock contention.* The strongest objection to claims is that they turn collisions into waiting. Cursor reported of its locks: "Twenty agents would slow down to the effective throughput of two or three, with most time spent waiting" @cursor2026scaling. It also reported that requiring full correctness before every commit "caused major serialization" @cursor2026selfdriving. Their locks were on a shared coordination file and on whole tasks; mine are on functions, with leases, queues and suggestions of free work. That difference is an argument, not evidence. Blocked time is one of the #n("prereg.count") pre-registered measurements precisely so that the objection gets a number.

*The Git curve is not expected to move.* My own cautious prediction for Opus on Git at 32 agents is #n("pred.git.opus.function_cautious.32")x against a published #n("pub.git.opus.32.speedup")x. The benchmark's Git task concentrates #n("pub.git.workloads") workloads on #n("ext.git.files") shared files; the fits put its flatness in contention, which ownership does not remove. If Dibs helps there, I expect it to show in wasted spend and in a trunk that stays green, not in speedup.

*Merge correctness.* "Matches" compares text with the maintainer's commit. A merge that differs may be correct, and one that matches may still fail to build; the replay runs no tests. Git's verdict is what today's `git merge-tree` says, not what happened on the day of the merge.

*Author as evaluator.* I built the system I evaluate. The mitigations are that every result file, the harness and the analysis are public, every number in this paper is generated from them, and the live predictions were committed before the runs.

= Related work

*Scaling models for agent teams.* Mieczkowski et al. apply Amdahl's Law and the USL to language-model teams of up to #n("ext.mieczkowski.max") agents and observe agents that "silently overwrite each other's work" when they edit one file @mieczkowski2026. Kim et al. fit a predictive model across agent architectures and benchmarks @kim2025scaling. Yang et al. partition a dependency graph so that agents get cohesive pieces, with the largest gains on the most dependency-dense projects @cocoder2026. My contribution next to these is narrow: a coupling term whose input is measured from a repository's history before any agent runs, and evidence of where that input stops being informative.

*Coordinating coding agents.* CooperBench finds two cooperating agents succeed well below a solo baseline and calls merge conflicts "a spatial coordination problem" @cooperbench2026. Geng and Neubig isolate agents in branches and integrate with tests, and note that integration stays sequential @caid2026. Liu et al. detect conflicting edits at write time @storm2026. Industry reports describe the same pressures: task lock files and agents overwriting each other @anthropic2026compiler, guidance that teammates own different files @claudecodeteams, a new source-control system for many concurrent changes @anthropic2026scion, and Cursor's experience with locks cited above.

*Claims and leases.* Several open tools let agents reserve work: file leases with expiry in mcp_agent_mail @agentmail, file leases enforced by an editor hook in polymatx/dibs @polymatxdibs, symbol locks that warn in wit @wit, and advisory claims next to weave's entity merge and its verifying `land` command @weave. The closest design to mine is shivamsriva31093/dibs, which grants scopes such as `path#name` atomically and checks a candidate commit before landing, for TypeScript and JavaScript @shivamdibs. The name is shared by coincidence; the projects are unrelated. Gas Town lands through a verifying merge queue @gastown.

*Merging and gating.* Mergiraf @mergiraf and weave @weave merge on syntax trees. Proactive conflict detection for human teams goes back at least to Brun et al. @brun2011.

*Collisions and the square of team size.* That conflicts grow with the number of pairs is old. Gray et al. derive that the reconciliation rate of disconnected replicas grows with the number of nodes and with the square of the work each does while disconnected, over the size of the database @gray1996: the same shape as $k^2 slash m_"eff"$ times the number of peers. A vendor study of teams of 1 to #n("ext.cork.max") coding agents reports that the collisions it counts grow "roughly with the square of the team" @cork2026; its harness is not public. Keeping a trunk green by checking before advancing is the idea of merge queues such as SubmitQueue @submitqueue2019 and Zuul @zuul.

*Classics.* Amdahl @amdahl1967 and Gunther @gunther2008 give the two classic speedup models. Optimistic concurrency control @kung1981 lets transactions run and validates at commit, which is what an agent team without claims does. Tay surveys how to model the cost of locking @tay1990.

= Conclusion

A repository's history says how often two independent changes touch the same thing, and that number gives a lower bound on how many agents can work at once before a collision is likely: between #n("fleet.n50_file.min") and #n("fleet.n50_file.max") agents by file, at even odds, for the #n("fleet.repos_in_table") repositories measured. Moving ownership from files to functions helps where code is the hot spot and does nothing where a shared bookkeeping file is. The same history does not explain why agent teams scale on NumPy and not on Git; the two look alike. Whatever separates them lives in the task, and the test of that is #if n("ts.status") == "done" [reported in §3.6] else [still running]. For the collisions a task does produce, merge engines resolve a minority, because conflicting changes almost always meet inside one function. That makes prevention worth testing, and the test was pre-registered before its first run.

#show bibliography: set text(size: 8.2pt)
#show bibliography: set par(justify: false)
#bibliography("refs.bib", style: "ieee", title: "References")

// ---------------------------------------------------------------------------
// Appendices
// ---------------------------------------------------------------------------

#counter(heading).update(0)
#set heading(numbering: "A.1")

= Reproducibility

Every number in this paper is read at build time from a file in the repository; `docs/paper/SOURCES.md` lists, for each, the file, the field and the file's SHA-256 at build time. This version was built from commit #raw(n("build.commit")) on #n("build.date").

*The paper.* From the repository root:
```
docs/paper/build.sh
```
It runs `make_inputs.py` with the Python environment in `model/`, compiles `paper.typ` with Typst, and renders the pages to PNG for inspection. Rerun it when the fleet or the live experiment writes new results.

*Fits, prediction and pre-registration.*
```
cd model
uv run python -m dibs_model.report
uv run python -m dibs_model.capacity
uv run python -m dibs_model.prereg
```

*Merge replay on Git.* The corpus comes from `experiments/replay`; the full commands, with paths, are in `results/replay/README.md`:
```
cargo build --release -p dibs-replay
target/release/dibs-replay run \
  --corpus corpus/git/merges.jsonl \
  --git-dir corpus/git/work.git \
  --out corpus/git/parts/git.engines.json \
  --no-collide --workers 4
```
followed by the collision stage (`--no-engines`) and `dibs-replay combine`.

*Fleet.* The GitHub Actions workflow #raw(n("fleet.workflow"))\; `experiments/replay/fleet/README.md` gives its inputs. The run used here is #link(n("fleet.run")).

*Model checking.*
```
cd spec/tla
TLC_WORKERS=3 TLC_HEAP_MB=2048 ./run.sh
python3 summarize.py
```

*Live experiment.* `experiments/collide/harness/README.md` gives the build (`cargo build -j 4 --release -p dibs-cli`, then the Go coordinator), a dry run with scripted agents, and the real cells; `collide/export.py` writes `results/collide/summary.json` and `collide/vs_prereg.py` scores it against the pre-registration.

= Model-checking runs <app-tla>

#v(0.2em)
#figure(
  placement: top,
  scope: "parent",
  rtable(
    columns: (auto, auto, auto, auto, 1fr, auto, auto, auto),
    align: (left, center, center, center, left, right, right, right),
    header: ([Configuration], [Agents], [Entities], [Landings], [Must show, and showed], [Distinct states], [Depth], [Trace]),
    ..T.tla.map(r => {
      let w = r.world.split(", ")
      (r.config, w.at(0), w.at(1), w.at(2),
       if r.must == r.showed { r.must } else { [#r.must; *showed* #r.showed] },
       r.distinct, r.depth, r.trace)
    }).flatten(),
  ),
  caption: [Model-checking runs with TLC. Landings is the most landings a run may make. Trace is the length, in states, of the counterexample TLC printed.],
) <tab-tla>

Every configuration and its expected outcome are in `spec/tla/models/`; `spec/tla/README.md` explains each and records the machine and settings of this run.

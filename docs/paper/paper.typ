// The Coordination Cost of Agent Teams.
// Every number in this file comes from build/numbers.json, written by
// make_inputs.py from the repository's result files. SOURCES.md lists the
// file and field behind each one. Build with docs/paper/build.sh.

#let D = json("build/numbers.json")
#let N = D.numbers
#let T = D.tables
#let n(k) = if k in N { N.at(k) } else { panic("missing number: " + k) }
#let pending(k) = n(k) == "in progress"
// The prose below states some orderings in words. Stop the build if the data no longer says so.
#let expect(k, v) = if n(k) != v { panic("text assumes " + k + " = " + v + ", data says " + n(k)) }
#expect("model.best_bic", "Amdahl, per curve")
#expect("model.best_aic", "Collision model, joint")
#expect("model.ho.best", "Carry S(16) forward")
#expect("conflicts.eng.order", "mergiraf, weave, dibs")
#expect("ts.verdict", "fails")
#expect("collide.status", "done")
#expect("collide.no_speedup", "yes")
#expect("run2.status", "done")
#expect("run2.apart", "yes")
#expect("run2.gate_no_better", "yes")
#expect("run3.status", "done")
#expect("run3.apart", "yes")
#expect("run3.gate_no_better", "yes")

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
    v(0.1em)
    text(size: 8.5pt, style: "italic", fill: grey)[Dibs: what comes after Git]
  })
  v(1.1em)
  align(left, block(width: 100%, inset: (x: 0.55in), {
    set par(justify: true)
    set text(size: 9pt)
    text(font: "Inter", weight: "bold", size: 8pt, fill: accent)[ABSTRACT]
    h(0.6em)
    [A public benchmark gave teams of #n("pub.size.min") to #n("pub.size.max") coding agents the same optimization tasks. On NumPy, #n("pub.opus.name") went from #n("pub.numpy.opus.1.speedup")x with one agent to #n("pub.numpy.opus.32.speedup")x with 32. On Git it went from #n("pub.git.opus.1.speedup")x to #n("pub.git.opus.32.speedup")x while the bill rose from #n("pub.git.opus.1.cost") to #n("pub.git.opus.32.cost"). I ask what a repository's history, a task's own code and a coordination protocol can each say about such a gap. From each history I measure the chance that two changes merged next to each other touch the same file or function and turn it into a lower bound on how many agents can work before some two collide (a _headcount_). Across #n("fleet.repos_in_table") repositories it is #n("fleet.n50_file.min") to #n("fleet.n50_file.max") by file at even odds, but NumPy and Git look alike (pair overlap #n("fleet.numpy.q_file") and #n("fleet.git.q_file")), so history does not explain the gap. A pre-registered test of the task's own code surface fails too: the measured order of the four tasks reversed the predicted one. Replaying every merge of #n("conflicts.repos") repositories, I find that in #n("conflicts.same") of #n("conflicts.real_conflicts_parsed") real conflicts in parsed languages (95% interval over repositories #n("conflicts.same.lo") to #n("conflicts.same.hi")) both sides changed the same function or named entity, the case a claim on that entity would have shown before either side wrote code. The cost: Git merged #n("conflicts.cost") of all same-entity overlaps cleanly anyway. On those conflicts Mergiraf merges #n("conflicts.eng.mergiraf.clean.pct") of files cleanly, weave #n("conflicts.eng.weave.clean.pct") and my entity merge #n("conflicts.eng.dibs.clean.pct"). I describe Dibs (leased claims on functions, a gate that checks a change before the trunk moves, signed receipts) and model-check its core in TLA+. In a pre-registered experiment with #n("collide.model") agents on a copy of the Git task (#n("collide.cells") cells), 8 agents without Dibs wasted #n("collide.n8.none.wasted") of their spend against #n("collide.n8.both.wasted") with claims and the gate. At 4 agents the order flipped between seeds, no cell got faster, and of #n("collide.v.total") written predictions #n("collide.v.held") held, #n("collide.v.failed") failed and #n("collide.v.inconclusive") were inconclusive. Every cell ran a build that predates fixes for defects the runs exposed.]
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

The authors' explanation is about the task, not the repository. A natural alternative is about the repository: perhaps some codebases are simply more tangled than others, and the tangle is visible in their history. This paper tests that alternative and finds it does not explain the gap; a pre-registered test of the task's own code surface, closer to the authors' explanation, also fails. It then asks what real conflicts look like across #n("conflicts.repos") repositories, what is left for a coordination protocol to do, and what such a protocol can and cannot be shown to do with live agents.

*Contributions.*
+ A _headcount_ for a codebase: a closed form from one measured quantity, the chance that two concurrent changes touch the same unit, with an argument that it is a lower bound for independent work (§3), reported for #n("fleet.repos_in_table") repositories.
+ Two negative results. Whole-history overlap is nearly the same for NumPy and Git (§3.5). A pre-registered measure of each task's own code surface ranks the four tasks in the reverse of the predicted order (§3.6).
+ Speedup models with a collision term, fitted to the published points and tested on held-out 32-agent points, where carrying the last value forward does as well (§2).
+ The anatomy of #n("conflicts.real_conflicts") real merge conflicts from every merge of #n("conflicts.repos") repositories: how often both sides changed one entity, how often such overlaps merge cleanly anyway, and how four merge engines fare on them (§5).
+ A coordination protocol with claims on syntactic entities, a verifying gate and signed receipts, with its core model-checked (§4).
+ A live experiment of #n("collide.cells") cells whose predictions were committed before any cell ran, reported against every prediction, including the one that failed, and with the defects the runs exposed, followed by a second pre-registered run of #n("run2.cells") cells on the fixed build, in which claims cut the share of spend wasted at #n("run2.top") agents from #n("run2.n8.none.wasted") to #n("run2.n8.both.wasted") (§6).

I do not show that the protocol raises Replit's Git curve. My own model predicts it mostly will not (§2.4), and no live cell got faster (§6).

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

I fit three models to all #n("pub.points") points in log space: Amdahl per curve, USL per curve, and a joint collision model in which $kappa_(t,m) = beta_m gamma_t$ for task $t$ and model $m$, with $gamma_"git" = 1$ (@tab-fit). The joint collision model has the best AIC (#n("model.comp.collision.aic") against #n("model.comp.amdahl.aic") for Amdahl); per-curve Amdahl has a slightly better BIC (#n("model.comp.amdahl.bic") against #n("model.comp.collision.bic")). Neither margin settles much.

#figure(
  rtable(
    columns: (1fr, auto, auto, auto, auto),
    align: (left, right, right, right, right),
    header: ([Model], [Params], [RSS], [AIC], [BIC]),
    ..T.comparison.map(r => (r.model, r.params, r.rss, r.aic, r.bic)).flatten(),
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
  A GitHub Actions workflow (#raw(n("fleet.workflow"))) ran the same measurement on #n("fleet.repos_listed") public repositories. It replayed #n("fleet.repos_replayed"), with #n("fleet.merges_extracted") merges read out of their histories. It dropped #n("fleet.repos_dropped") that have fewer than #n("fleet.min_merges") two-parent merges: such projects have too few merge commits for this method to read. A likely reason, which I did not check per project, is that they land work by squash or rebase.#if n("fleet.repos_counted_only") != "0" [ For #n("fleet.repos_counted_only") more, the run counted the merges but has not yet replayed them.] #if n("fleet.repos_failed") == "1" [One more could not be counted.] else [A further #n("fleet.repos_failed") could not be counted.] @fig-headcount gives the headcount of every replayed repository; the table behind it, with intervals and the hottest unit of each repository, is `results/replay/fleet/README.md`, written by the same workflow.#if n("fleet.partial") != "0" [ #T.capacity.filter(r => not r.whole).map(r => r.repo).join(" and ") cover only the oldest part of their history.]

  #figure(
    image("build/fig_fleet_headcount.svg", width: 100%),
    caption: [Headcount at 50% for the #n("fleet.repos_in_table") repositories the fleet replayed, from adjacent mainline merges.],
  ) <fig-headcount>

  Three things stand out. The headcount at 50% is small everywhere: #n("fleet.n50_file.min") to #n("fleet.n50_file.max") by file (median #n("fleet.n50_file.median")), #n("fleet.n50_fn.min") to #n("fleet.n50_fn.max") by function (median #n("fleet.n50_fn.median")). Function grain raises it in #n("fleet.fn_gain") repositories, most where code files are the hot spots: in redis, $q$ falls from #n("fleet.redis.q_file") to #n("fleet.redis.q_fn"). And in #n("fleet.hot_fn_wholefile") of #n("fleet.repos_in_table") repositories the hottest unit at function grain is a whole file the parser could not split: a build file, a dependency list, a changelog. In CPython, #n("fleet.cpython.hot") is touched by #n("fleet.cpython.hot_share") of topics; in pandas, #n("fleet.pandas.hot") by #n("fleet.pandas.hot_share"). In SQLite's Git mirror every topic touches #n("fleet.sqlite.manifest"), which look like bookkeeping files of the mirror and not code (I did not confirm how they are produced), so its headcount of #n("fleet.sqlite.n50_file") measures bookkeeping, not code. Claims on functions cannot help with such files. Generating them at landing time instead of editing them by hand would; that is a design direction, not something I tested.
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

== The task's own surface: a failed pre-registered test

The alternative is that what matters is how a task's timed workloads overlap on the code a team may edit. A separate analysis measured that for all four of the benchmark's tasks. Each workload's footprint is the set of editable functions reachable by name from the functions its timed driver calls; the effective number of independent workloads is $W slash (1 + (W - 1) overline(J))$, with $overline(J)$ the mean pairwise Jaccard overlap of the footprints. The predicted order of the tasks by that number (#n("ts.predicted")) and the rule that decides the verdict were committed as #n("ts.pred.commit") (#n("ts.pred.recorded")), before any overlap was computed (`results/tasksurface/prereg.json`).

The test *#n("ts.verdict")*. The measured order is #n("ts.observed"): the two ends are swapped, with a Spearman correlation of #n("ts.rho.neff") against the speedups. By this measure NumPy's #n("ts.numpy.workloads") workloads are about one independent job and Git's #n("ts.git.workloads") about #n("ts.git.neff") (@tab-tasksurface). Two corrections made after the run (parser errors in NumPy's vendored C++ headers, #n("ts.dropped.numpy") units dropped; a depth search made deterministic) sit beside the registered numbers; with them the verdict is still that the test #n("ts.verdict.corrected").

#figure(
  rtable(
    columns: (1fr, auto, auto, auto, auto, auto),
    align: (left, right, right, right, right, right),
    header: ([Task], [Editable fns], [$W$], [Eff. $W$], [$H_(50%)$], [Opus, 32]),
    ..T.tasksurface.map(r => (r.task,
      if r.functions == r.functions_c { r.functions } else [#r.functions (#r.functions_c)],
      r.workloads,
      if r.neff == r.neff_c { r.neff } else [#r.neff (#r.neff_c)],
      if r.h50 == r.h50_c { r.h50 } else [#r.h50 (#r.h50_c)],
      r.speedup)).flatten(),
  ),
  caption: [Task surfaces, registered run, with corrected values in parentheses where they differ. $W$: timed workloads; Eff. $W$: effective independent workloads; $H_(50%)$: headcount on the surface with 3-function edits. Last column: published speedup at 32 agents.],
) <tab-tasksurface>

One observation, which is not a finding: the headcount on each task's surface ranks the four tasks in the order of their published speedups (Spearman #n("ts.rho.headcount")), and so does the plain count of editable functions (#n("ts.rho.size")). With four tasks this cannot tell workload independence from code size; a larger surface simply leaves more room to spread edits out. The static measure is also coarse on large code. A runtime check found #n("ts.sqlglot.runtime") effective workloads on SQLGlot where static reach gives #n("ts.sqlglot.static"), so the static numbers overstate sharing there; on Git every function that ran had been predicted. NumPy and SQLite have no runtime check. Under a random order of four tasks an exact match has probability #n("ts.chance.exact"), so no ordering of four points is strong evidence either way.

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

= What real conflicts look like

Claims prevent overlap; a merge engine resolves it after the fact. Which one a real conflict calls for depends on where the two sides met. To see that, the fleet replayed, file by file, every merge of #n("conflicts.repos") repositories that has a file both sides changed: the merge base, both sides and the file the maintainer committed.#if n("conflicts.repos_sampled") != "0" [ It replayed a further #n("conflicts.repos_sampled") (#n("conflicts.repos_sampled.names")) on a sample only; they are left out of the pooled numbers.] else [ No repository is on a sample.]

*Corpus.* In all, #n("conflicts.merges_replayed") merges change at least one file on both sides, #n("conflicts.both_changed_files") such files. Of those, #n("conflicts.files_replayed") were replayed. Left out were #n("conflicts.skip.several_merge_bases") files in merges with several merge bases (Git merges against a virtual base the corpus does not store), #n("conflicts.skip.deleted_on_one_side") deleted on one side, #n("conflicts.skip.binary") binary, #n("conflicts.skip.larger_than_2_MiB") larger than 2 MiB and #n("conflicts.skip.symbolic_link_or_submodule") symbolic links or submodules. A _real conflict_ is a replayed file on which `git merge-file` with the histogram diff reports a conflict: #n("conflicts.real_conflicts") files. Of these, #n("conflicts.real_conflicts_parsed") (#n("conflicts.parsed_share")) are in a language Dibs parses (C, Go, JavaScript, TypeScript, Python, Rust), and for those each side's change is mapped to the functions, methods, classes and other named entities it touched.

*Where the sides met.* In #n("conflicts.real_conflicts_same_entity") of the #n("conflicts.real_conflicts_parsed") parsed conflicts, #n("conflicts.same"), both sides changed at least one same entity. The 95% interval, #n("conflicts.same.lo") to #n("conflicts.same.hi"), resamples repositories (#n("conflicts.boot") replicates), so it reflects how much the share varies between codebases. Among the #n("conflicts.big.repos") repositories with at least #n("conflicts.min_parsed") parsed conflicts the share runs from #n("conflicts.big.min") (#n("conflicts.big.lowest")) to #n("conflicts.big.max"), and it is at or above 90% in #n("conflicts.big.ge90") of them (@fig-share). The two largest contributors, #n("conflicts.top"), hold #n("conflicts.top.share") of the parsed conflicts; without them the pooled share is #n("conflicts.no_top.same")#if n("conflicts.repos_sampled") != "0" [, and with the #n("conflicts.repos_sampled") sampled repositories added it is #n("conflicts.all.same")]. A claim on the entity would have shown each of these overlaps before either side wrote code.

The cost side is as large. Of #n("conflicts.same_entity_overlaps") same-entity overlaps in parsed files, conflicted or not, Git merged #n("conflicts.same_entity_overlaps_git_clean") (#n("conflicts.cost")\; interval #n("conflicts.cost.lo") to #n("conflicts.cost.hi")) cleanly anyway. A claim would have held those up for nothing, or turned them into waiting. Per repository this share runs from #n("conflicts.cost.min") to #n("conflicts.cost.max"). Both shares lean on one rule: a change outside any named entity, such as an import or a top-level statement, counts against the whole file, so it overlaps whatever the other side changed in that file. That rule raises both shares, and the replay does not report by how much.

#figure(
  image("build/fig_fleet_share.svg", width: 100%),
  caption: [Per repository (grey, area by count; repositories with at least #n("conflicts.min_parsed") cases) and pooled over #n("conflicts.repos") repositories (color, with the 95% interval from resampling repositories). Top: real conflicts in parsed files where both sides changed one entity. Bottom: same-entity overlaps Git merged without a conflict.],
) <fig-share>

*Four engines.* Each engine ran on every one of the #n("conflicts.eng.files") replayed files that the recorded merge left conflicted (`git merge-tree` on the two parents). #n("conflicts.eng.in_real") of them are among the real conflicts above; #n("conflicts.eng.row_only") are files `git merge-file` merges, and #n("conflicts.eng.real_only") real conflicts that `git merge-tree` merged are not in this set. The engines are `git merge-file`, Mergiraf @mergiraf, weave @weave, and the entity merge in Dibs (@tab-engines, @fig-engines). For each file and engine, _clean_ means no conflict; _matches_ means clean and equal, once all whitespace is removed, to the file the maintainer committed; _differs_ means clean but not equal, which is either a wrong merge or a different valid one, and the replay cannot tell which. Mergiraf is clean on #n("conflicts.eng.mergiraf.clean.pct") (#n("conflicts.eng.mergiraf.match.pct") matching), weave on #n("conflicts.eng.weave.clean.pct") (#n("conflicts.eng.weave.match.pct")), and Dibs on #n("conflicts.eng.dibs.clean.pct") (#n("conflicts.eng.dibs.match.pct")), the fewest. That is the anatomy seen from the other side: an entity-level merge cannot resolve two changes to one entity, by construction. On the #n("conflicts.real_conflicts_different_entities") parsed conflicts where the sides changed different entities, the case it is built for, Dibs merged #n("conflicts.real_conflicts_different_entities_dibs_clean") (#n("conflicts.diff_dibs.pct")). Mergiraf works on syntax-tree nodes below the entity, which is why it resolves more; #n("conflicts.eng.mergiraf.differ.share") of its clean files differ from the commit, against #n("conflicts.eng.weave.differ.share") for weave and #n("conflicts.eng.dibs.differ.share") for Dibs. On a seeded sample of #n("conflicts.cleansample.files") files Git merged cleanly, the engines report conflicts on #n("conflicts.cleansample.mergiraf.conflict") (Mergiraf), #n("conflicts.cleansample.weave.conflict") (weave) and #n("conflicts.cleansample.dibs.conflict") (Dibs).

#figure(
  rtable(
    columns: (1fr, auto, auto, auto, auto, auto),
    align: (left, right, right, right, right, right),
    header: ([Engine], [Clean], [Matches], [Differs], [Conflict], [Error]),
    ..("git", "mergiraf", "weave", "dibs").map(e => {
      let name = (git: "git", mergiraf: "Mergiraf", weave: "weave", dibs: "Dibs").at(e)
      (name, n("conflicts.eng." + e + ".clean"), n("conflicts.eng." + e + ".match"),
       n("conflicts.eng." + e + ".differ"), n("conflicts.eng." + e + ".conflict"),
       n("conflicts.eng." + e + ".error"))
    }).flatten(),
  ),
  caption: [Four engines on the #n("conflicts.eng.files") files the recorded merge left conflicted, every merge of #n("conflicts.repos") repositories. Error includes timeouts.],
) <tab-engines>

#figure(
  image("build/fig_engines.svg", width: 100%),
  caption: [@tab-engines as shares. Errors (weave, mostly) are too few to see.],
) <fig-engines>

*Git in detail.* A separate replay of Git's own history at commit #raw(n("rep.git.head")) adds merge-level outcomes and timings. Of its #n("rep.git.records") two-parent merges, #n("rep.files.replayed") both-changed files were replayed (`git merge-tree` reproduces the corpus verdict on #n("rep.files.agree") and disagrees on #n("rep.files.disagree")). On the #n("rep.git_conflict.files") files Git could not merge the order is the same: Mergiraf #n("rep.git_conflict.mergiraf.clean.pct"), weave #n("rep.git_conflict.weave.clean.pct"), Dibs #n("rep.git_conflict.dibs.clean.pct"). Of #n("rep.m.conflicted") Git-conflicted merges, Dibs resolves every file in #n("rep.m.dibs")\; on the #n("rep.m.sub") where every engine ran on every file, Mergiraf resolves #n("rep.m.mergiraf") and weave #n("rep.m.weave"). Over all replayed files Dibs reports a conflict on #n("rep.dibs.loss") that Git merged cleanly. Median time per file is #n("rep.ms.git") ms for Git, #n("rep.ms.mergiraf") for Mergiraf, #n("rep.ms.weave") for weave and #n("rep.ms.dibs") for Dibs (p99 #n("rep.ms.dibs.p99") ms).

= A pre-registered live experiment

*Design.* A lab repository holds Git's `xdiff` with #n("prereg.history.file.units") editable files and a task that paraphrases the benchmark's Git workload. Teams of #n("prereg.sizes") #n("collide.model") agents (headless Claude Code #n("collide.claude_version") @claudecodeheadless, #n("collide.budget_min") minutes each) work on it at once. Four arms: _none_ (no claims, no gate; the harness merges each agent's branch in finishing order), _claims_ (claims and the edit hook; harness merges), _gate_ (agents land through the gate; no claims) and _both_. There are #n("collide.cells") cells: every arm at 4 agents with #n("collide.seeds4") seeds and at 8 agents with #n("collide.seeds8"). The harness records conflicts, rejected landings by reason, a trunk broken by a merge that fails the check, wasted spend (the whole spend of agents with nothing on the trunk at the end), blocked time (from a denied claim or blocked edit to that agent's next grant), and the final trunk's speedup against an A/A noise floor.

*Predictions.* Before any run that used a model, I wrote the model's predictions to `results/model/prereg.json` and committed it alone as #n("prereg.commit") (#n("prereg.commit_time")), pushed to the public repository at #n("prereg.push_time"). The model's input was the lab's own hot spots: with agents weighting files and functions as Git's history does, two agents share a file with probability #n("prereg.history.file.q") and a function with probability #n("prereg.history.function.q") (over #n("prereg.history.function.units") function units). @tab-prereg quotes each prediction's direction and the outcome that would count against it, with the verdict that fixed rules, also written before any cell ran, give for it. The pre-registration says that "a single cell cannot refute a size; the directions are the test".

#figure(
  placement: top,
  scope: "parent",
  rtable(
    columns: (auto, auto, auto, auto, auto, auto, auto, auto, auto, auto, auto, auto),
    align: (left, right, right, right, right, right, right, right, right, right, right, right),
    header: ([Arm], [$N$], [Seed], [Landed], [Conflicts], [Stale], [Denied / blocked], [Blocked], [Wasted], [Spend], [Wall], [Speedup (95%)]),
    ..T.collide_cells.map(r => (r.arm, r.agents, r.seed, r.landed, r.conflicts, r.stale, r.denials, r.blocked,
      r.wasted, r.spent, r.wall, r.speedup)).flatten(),
  ),
  caption: [All #n("collide.cells") live cells. Landed: agents with a change on the trunk at the end. Stale: gate rejections because the trunk had changed under the agent. Denied / blocked: claim denials and edits the hook blocked. Blocked: time summed over agents. Wasted: share of spend by agents with nothing on the trunk. Spend: list-price cost Claude Code reports. Speedup: final trunk against the baseline; no cell cleared its A/A noise floor (#n("collide.noise.min") to #n("collide.noise.max")).],
) <tab-cells>

*Results* (@tab-cells, @fig-collide). At 8 agents the arms separate. Without claims or the gate, #n("collide.n8.none.conflicts") of 8 merges stopped on a conflict and #n("collide.n8.none.lost") agents ended with nothing on the trunk: #n("collide.n8.none.wasted") of the spend was wasted. With claims alone the waste was #n("collide.n8.claims.wasted") (#n("collide.n8.claims.landed") of 8 landed, no conflicts), with the gate alone #n("collide.n8.gate.wasted") (#n("collide.n8.gate.landed") of 8; #n("collide.n8.gate.stale") stale rejections, after which agents synced and tried again), and with both #n("collide.n8.both.wasted") (#n("collide.n8.both.landed") of 8). At 4 agents the arms do not rank. Seed 1 gives none #n("collide.n4s1.none.wasted") and both #n("collide.n4s1.both.wasted")\; seed 2 gives none #n("collide.n4s2.none.wasted") and both #n("collide.n4s2.both.wasted"). One agent's choice moves a 4-agent cell by about a quarter of its spend, so these numbers say little until there are more seeds.

#figure(
  image("build/fig_collide.svg", width: 100%),
  caption: [Wasted share of spend in every live cell. At 8 agents (one seed) the four arms separate; at 4 agents the two seeds disagree.],
) <fig-collide>

The costs are as plain. No cell's final trunk was faster than its noise floor, and 8 agents were not faster than 4 in any arm. Claims cost time: blocked time summed over agents reached #n("collide.n8.claims.blocked") s with claims and #n("collide.n8.both.blocked") s with both at 8 agents, and the claims cell ran longer than the none cell of the same size and seed in #n("collide.slower.claims.none") of #n("collide.slower.claims.none.of") pairs. The gate cost more wall time still (longer than none in #n("collide.slower.gate.none") of #n("collide.slower.gate.none.of"))\; adding claims to the gate made the cell shorter in #str(int(n("collide.slower.both.gate.of")) - int(n("collide.slower.both.gate"))) of #n("collide.slower.both.gate.of") pairs. No trunk broke in any cell (#n("collide.broken_total") in all), so these cells do not show the gate preventing a broken trunk; they show it turning overlaps into stale rejections instead of conflicts.

*Verdicts.* Of the #n("collide.v.total") predictions, #n("collide.v.held") held (#T.collide_verdicts.filter(v => v.verdict == "held").map(v => v.metric).join(" and ")), #n("collide.v.failed") failed (#T.collide_verdicts.filter(v => v.verdict == "failed").map(v => v.metric).join(", ")) and #n("collide.v.inconclusive") were inconclusive (#T.collide_verdicts.filter(v => v.verdict == "inconclusive").map(v => v.metric).join(", ")). The failure is the weakest kind: the model called a broken trunk in _none_ at 8 agents likely, not certain, and one cell without one fires the fixed rule. Each inconclusive verdict has one direction check that held and one that failed; for conflicts, the gate also had none at 8 agents, because there an overlap becomes a stale rejection.

*What the runs exposed.* Every cell ran one `dibs` binary, built at #n("collide.build.time") from commit #n("collide.build.commit"), before commit #n("collide.fix.commit") (#n("collide.fix.time")), which ties a grant to the current trunk. Reading the transcripts found defects in that build. Every `dibs call` and `dibs map` from an agent failed with "response too big", so agents got claims only through the edit hook (fixed in #n("collide.toobig.commit")). A claim granted after the previous holder had merged did not bring the new holder's worktree up to date, so it edited old text and its plain merge conflicted. And an agent the hook told to undo an edit in a function someone else held reverted it and stopped, instead of waiting or moving on. The last two are how the arms with claims lost work in these cells. Another confound: the lab repository routed every merge through the Dibs entity merge driver, so the _none_ arm was not plain Git. A replay of the _none_ and _claims_ merges with Git's line merge gives #n("collide.lm.line") conflicts where the cells measured #n("collide.lm.measured"), #if n("collide.lm.same") == "yes" [the same in every cell] else [*not* the same in every cell]. A second run with #n("collide.run2.fixes") product fixes, a new harness and #n("collide.run2.seeds") planned seeds per cell was pre-registered (`results/collide/prereg_run2.json`, #n("collide.run2.recorded")) and is reported below. It tests a changed product, so it is not a replication of this one.

*Run 2* (@tab-run2). The second run kept the task and the four arms, ran #n("run2.runs") cells per arm at #n("run2.sizes") agents on one fixed build, and measured waste differently: an agent's wasted spend is what it spent on attempts that were turned down, up to its next landing, plus what it spent after its last landing. The two runs' shares are therefore not comparable with each other. Under the rule written down first, the verdict is "#n("run2.verdict")". At #n("run2.top") agents, plain Git wasted #n("run2.n8.none.wasted") of the spend (#n("run2.n8.none.wasted.min") to #n("run2.n8.none.wasted.max") over seeds) and claims with the gate #n("run2.n8.both.wasted") (#n("run2.n8.both.wasted.min") to #n("run2.n8.both.wasted.max")); the two ranges do not overlap. At 4 agents the means are #n("run2.n4.none.wasted") (#n("run2.n4.none.wasted.min") to #n("run2.n4.none.wasted.max")) and #n("run2.n4.both.wasted") (#n("run2.n4.both.wasted.min") to #n("run2.n4.both.wasted.max")). Claims carry the effect: the gate alone wasted #n("run2.n8.gate.wasted"), no less than plain Git, because an overlap becomes a rejected landing that the agent redoes, and claims alone wasted #n("run2.n8.claims.wasted"). No arm made the code faster (mean speedups #n("run2.speedup.min")x to #n("run2.speedup.max")x). #n("run2.left_out") plain Git cells are left out because an agent ran `pkill -f check.sh` and stopped its teammates; each was rerun with the next seed, and the summary file records both.

*Run 3.* The third run repeated run 2's design at #n("run3.top") agents, with the same binaries, #n("run3.runs") cells per arm, and predictions recorded before any cell at that size (`results/collide/prereg_run3.json`). One thing changed in the harness after a pilot cell: each agent's prompt is passed on standard input, so that one agent's `pkill` cannot match the others' command lines. The verdict under the rule written down first is "#n("run3.verdict")". Plain Git wasted #n("run3.n16.none.wasted") of the spend (#n("run3.n16.none.wasted.min") to #n("run3.n16.none.wasted.max")) and claims with the gate #n("run3.n16.both.wasted") (#n("run3.n16.both.wasted.min") to #n("run3.n16.both.wasted.max")); the ranges do not overlap. Claims alone wasted #n("run3.n16.claims.wasted") and the gate alone #n("run3.n16.gate.wasted") (#n("run3.n16.gate.wasted.min") to #n("run3.n16.gate.wasted.max")). No arm made the code faster (mean speedups #n("run3.speedup.min")x to #n("run3.speedup.max")x). One gate-only cell landed far fewer changes than the other two, in a period when the laptop was also running other work and one agent had killed shell loops by name; it is kept, as the rule requires, and leaving it out changes no prediction. The run was not on a quiet machine.

#figure(
  placement: top,
  scope: "parent",
  rtable(
    columns: (auto, auto, auto, auto, auto, auto, auto, auto),
    align: (left, right, right, right, right, right, right, right),
    header: ([Arm], [$N$], [Cells], [Wasted share], [Spend per landed change], [Landed changes], [Blocked share], [Speedup]),
    ..T.collide2_arms.map(r => (r.arm, r.agents, r.runs, r.wasted, r.per_change, r.landed, r.blocked, r.speedup)).flatten(),
  ),
  caption: [Run 2 by arm and team size: the mean over cells, with the lowest and highest cell in brackets. Wasted share: spend on turned-down attempts and after the last landing, over all spend. Blocked share: agent time between a claim denial and the next grant.],
) <tab-run2>

#figure(
  placement: top,
  scope: "parent",
  {
    set par(justify: false)
    rtable(
      columns: (auto, 1fr, 1fr, auto),
      align: (left, left, left, left),
      header: ([Metric], [Predicted direction], [Counts against the model], [Verdict]),
      ..T.prereg.map(r => {
        let v = T.collide_verdicts.find(x => x.metric == r.metric)
        (r.metric, r.direction, r.against, if v == none [pending] else [*#v.verdict*])
      }).flatten(),
    )
  },
  caption: [The #n("prereg.count") pre-registered predictions, quoted from `results/model/prereg.json` (commit #n("prereg.commit")), and the verdict from `results/collide/vs_prereg.json`. "none", "claims", "gate" and "both" are the arms; $N$ is team size.],
) <tab-prereg>

= Threats and limits

*Derived against measured.* The measured quantities are: the published points (copied and checked against their source), the pair overlap rates and collision windows from history, the replayed merges and their outcomes, the task-surface footprints, the live cells, and the model-checking results. The headcounts, the speedup fits and the function-level predictions are derived from those by formulas stated above. A headcount is a model quantity, not a team size anyone observed.

*History is a proxy for agents.* Adjacent topics on a mainline were written by different people over days, on whatever they chose. Agents given one task converge: in the lab, the model's two-agent file overlap is #n("prereg.history.file.q"), against #n("cap.git.file.q") in Git's history, and it rises to #n("prereg.hot_path.file.q") if agents all chase the profile's hot path. Headcounts from history are therefore optimistic for a team on one task, even though they are lower bounds for independent work.

*Footprint size differs between the two models.* The headcounts use the footprints history actually has: a mean Git topic touches #n("cap.git.file.footprint") files and #n("cap.git.function.footprint") entities. The pre-registered prediction assumes each agent lands one change of #n("prereg.footprint.files") files and #n("prereg.footprint.functions") functions. Numbers from one model should not be carried into the other: $q$ grows roughly with the square of footprint size.

*Coverage of the replays.* The conflict anatomy covers every merge of #n("conflicts.repos") repositories#if n("conflicts.repos_sampled") != "0" [; #n("conflicts.repos_sampled") larger ones were replayed on a sample and are left out of the pooled shares]#if n("conflicts.partial") != "0" [, #n("conflicts.partial") of them over part of its history only (#n("conflicts.partial.note"))]. #n("conflicts.skip.several_merge_bases") both-changed files sit in merges with several merge bases and were not replayed; the engines may behave differently on them. Mergiraf and weave saw only a seeded sample of the files Git merged cleanly. Two headcount rows cover only the oldest part of a history. Dropping the #n("rep.sens.dropped") Git topics with the largest footprints moves Git's pair rates to #n("rep.sens.file.q") and #n("rep.sens.function.q")\; the headline uses all topics.

*Parser fallbacks.* In Git, #n("rep.whole_file") of #n("rep.file_changes") file changes fell back to a whole-file unit because the file had no grammar or did not parse. The function-grain $q$ is an upper bound on what a perfect parser would give, and the fleet shows the hottest units are exactly these files. The same fallback, applied to a change outside any entity, raises the same-entity share of real conflicts and its cost side (§5) by an amount the replay does not report.

*The live experiment is small.* Run 2 has #n("run2.runs") cells per arm on one task, one model family and teams of at most #n("run3.top") agents (three cells per arm at each size), and it tests a changed product, so it does not replicate run 1. Run 1 ran an old build: two seeds at 4 agents and one at 8, one model family, one task of #n("prereg.history.file.units") files. The two seeds at 4 agents disagree by about a quarter of a cell's spend in the same arm. Every cell ran a build that predates the fixes in §6, and the _none_ arm merged with the entity merge driver, not Git's line merge, though a replay shows the same conflicts either way. #if n("collide.killed") == "0" [No agent was stopped at the budget: every agent ended on its own, after a small number of changes, so each cell measures about one round of work.] else [#n("collide.killed") agents were stopped at the budget.] Spend is the list-price cost Claude Code reports, not an invoice. The bench ran on a laptop with other jobs; it marked the machine busy during #n("collide.busy") of #n("collide.cells") benches.

*Small N and one source of truth.* The published data is one median per point; the article reports neither run counts nor variance, so the fits weight every point equally. $kappa$ is identified on #n("model.id.kappa.identified") of #n("pub.curves") curves. The held-out test has #n("pub.curves") points. The task-surface test has four tasks.

*No claimable benchmark score.* The benchmark's official judge reports a score as claimable only on its reference machine, and it refuses to start on a host with fewer than #n("bench.cpus_needed") logical CPUs; the free CI runner available to me has #n("bench.cpus_runner"). Runs of the unmodified judge inside a larger virtual machine on that runner give correctness verdicts that carry over, and timings that do not. I report no benchmark score or timing in this paper (`experiments/bench/README.md`).

*Lock contention.* The strongest objection to claims is that they turn collisions into waiting. Cursor reported of its locks: "Twenty agents would slow down to the effective throughput of two or three, with most time spent waiting" @cursor2026scaling. It also reported that requiring full correctness before every commit "caused major serialization" @cursor2026selfdriving. Their locks were on a shared coordination file and on whole tasks; mine are on functions, with leases, queues and suggestions of free work. The live cells give the objection a number, not an answer: #n("collide.n8.claims.blocked") s of blocked time with claims at 8 agents, and longer cells than without claims.

*The Git curve is not expected to move.* My own cautious prediction for Opus on Git at 32 agents is #n("pred.git.opus.function_cautious.32")x against a published #n("pub.git.opus.32.speedup")x. The benchmark's Git task concentrates #n("pub.git.workloads") workloads on #n("ext.git.files") shared files; the fits put its flatness in contention, which ownership does not remove. If Dibs helps there, I expect it to show in wasted spend and in a trunk that stays green, not in speedup, and the live cells showed no speedup.

*Merge correctness.* "Matches" compares text with the maintainer's commit. A merge that differs may be correct, and one that matches may still fail to build; the replays run no tests. Git's verdict is what today's Git says, not what happened on the day of the merge.

*Author as evaluator.* I built the system I evaluate, and wrote the harness and analyses. The mitigations are that every result file, the harness and the analysis are public, every number in this paper is generated from them, and the predictions for the live cells and the task-surface test were committed before they ran.

= Related work

*Scaling models for agent teams.* Mieczkowski et al. apply Amdahl's model and the USL to language-model teams of up to #n("ext.mieczkowski.max") agents and observe agents that "silently overwrite each other's work" when they edit one file @mieczkowski2026. Kim et al. fit a predictive model across agent architectures and benchmarks @kim2025scaling. Yang et al. partition a dependency graph so that agents get cohesive pieces, with the largest gains on the most dependency-dense projects @cocoder2026. My contribution next to these is narrow: a coupling term whose input is measured from a repository's history before any agent runs, and evidence of where that input stops being informative.

*Coordinating coding agents.* CooperBench finds two cooperating agents succeed well below a solo baseline and calls merge conflicts "a spatial coordination problem" @cooperbench2026. Geng and Neubig isolate agents in branches and integrate with tests, and note that integration stays sequential @caid2026. Liu et al. detect conflicting edits at write time @storm2026. Industry reports describe the same pressures: task lock files and agents overwriting each other @anthropic2026compiler, guidance that teammates own different files @claudecodeteams, a new source-control system for many concurrent changes @anthropic2026scion, and Cursor's experience with locks cited above.

*Claims and leases.* Several open tools let agents reserve work: file leases with expiry in mcp_agent_mail @agentmail, file leases enforced by an editor hook in polymatx/dibs @polymatxdibs, symbol locks that warn in wit @wit, and advisory claims next to weave's entity merge and its verifying `land` command @weave. The closest design to mine is shivamsriva31093/dibs, which grants scopes such as `path#name` atomically and checks a candidate commit before landing, for TypeScript and JavaScript @shivamdibs. The name is shared by coincidence; the projects are unrelated. Gas Town lands through a verifying merge queue @gastown.

*Merging and gating.* Mergiraf @mergiraf and weave @weave merge on syntax trees. Proactive conflict detection for human teams goes back at least to Brun et al. @brun2011.

*Collisions and the square of team size.* That conflicts grow with the number of pairs is old. Gray et al. derive that the reconciliation rate of disconnected replicas grows with the number of nodes and with the square of the work each does while disconnected, over the size of the database @gray1996: the same shape as $k^2 slash m_"eff"$ times the number of peers. A vendor study of teams of 1 to #n("ext.cork.max") coding agents reports that the collisions it counts grow "roughly with the square of the team" @cork2026; its harness is not public. Keeping a trunk green by checking before advancing is the idea of merge queues such as SubmitQueue @submitqueue2019 and Zuul @zuul.

*Classics.* Amdahl @amdahl1967 and Gunther @gunther2008 give the two classic speedup models. Optimistic concurrency control @kung1981 lets transactions run and validates at commit, which is what an agent team without claims does. Tay surveys how to model the cost of locking @tay1990.

= Conclusion

A repository's history says how often two independent changes touch the same thing, and that gives a lower bound on how many agents can work at once before a collision is likely: #n("fleet.n50_file.min") to #n("fleet.n50_file.max") agents by file, at even odds, for #n("fleet.repos_in_table") repositories. That number does not explain why agent teams scale on NumPy and not on Git; the two look alike, and a pre-registered measure of each task's own code surface failed too. When changes do collide, they almost always meet inside one entity: #n("conflicts.same") of real conflicts in parsed languages across #n("conflicts.repos") repositories, which is why an entity merge resolves the fewest of them and why claims are worth testing. The same replay prices that idea: most same-entity overlaps merge cleanly anyway. In #n("collide.cells") live cells with an early build, claims and the gate together wasted nothing at 8 agents where plain merging lost #n("collide.n8.none.wasted") of the spend, but they made no team faster, cost blocked time, and did not separate from plain merging at 4 agents. The fixed build is pre-registered for the next run.

#show bibliography: set text(size: 8.2pt)
#show bibliography: set par(justify: false)
#bibliography("refs.bib", style: "ieee", title: "References")

// ---------------------------------------------------------------------------
// Appendices
// ---------------------------------------------------------------------------

#counter(heading).update(0)
#set heading(numbering: "A.1")

= Reproducibility

Every number in this paper is read at build time from a file in the repository; `docs/paper/SOURCES.md` lists, for each, the file, the field and the file's SHA-256 at build time. This version was built from commit #raw(n("build.commit")) on #n("build.date"). The fleet's conflict file, `results/replay/fleet/conflicts.json`, was still being extended; its numbers were read at commit #raw(n("conflicts.commit")) (#n("conflicts.commit_time")).

*The paper.* From the repository root:
```
docs/paper/build.sh
```
It runs `make_inputs.py` with the Python environment in `model/`, compiles `paper.typ` with Typst, and renders the pages to PNG for inspection. Rerun it when the fleet or the live experiment writes new results; the prose stops the build if an ordering it states in words no longer holds.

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

*Fleet.* The GitHub Actions workflow #raw(n("fleet.workflow"))\; `experiments/replay/fleet/README.md` gives its inputs, and `results/replay/fleet/conflicts.json` lists the runs and the commands that collected them.

*Task surface.* `experiments/tasksurface/reproduce.sh` downloads the pinned sources, reruns the registered code and the corrected code, and writes `results/tasksurface/summary.json`.

*Model checking.*
```
cd spec/tla
TLC_WORKERS=3 TLC_HEAP_MB=2048 ./run.sh
python3 summarize.py
```

*Live experiment.* The harness README (`experiments/collide/harness/README.md`) gives the build (`cargo build -j 4 --release -p dibs-cli`, then the Go coordinator), a dry run with scripted agents, and the real cells; `collide/export.py` writes `results/collide/summary.json`, `collide/vs_prereg.py` scores it against the pre-registration, and `collide/linemerge.py` replays the plain merges with Git's line merge. `results/collide/README.md` gives the exact command of every cell.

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

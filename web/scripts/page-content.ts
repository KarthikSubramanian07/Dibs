/**
 * The text of every page as plain data (see src/views/pageDoc.ts), for the
 * copy the build writes into each page shell and for the Markdown copy
 * agents get with `Accept: text/markdown`.
 *
 * Every number comes from the same result files the live page fetches
 * (dist/data/measured/..., copied from results/ by sync-results.ts), read
 * through the same functions the page uses (src/views/landing/data.ts).
 * A file that is missing leaves its sentence out; nothing is filled in.
 *
 * data.ts imports its neighbours without file extensions, as Vite allows.
 * Plain Node needs them, so prerender-routes.ts installs a resolve hook
 * before it loads this file. Vitest resolves them on its own.
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { CollideRun2Digest, ConflictsDigest, FleetDigest, RepoDigest } from '../src/data/replay.ts';
import { formatExact } from '../src/format.ts';
import { type RouteInfo, markdownPath } from '../src/routes.ts';
import { ARM_NAMES, benchHeadline, conflictFacts, headcount, heldOutHeadline, percentOne, scaleFacts, tlaHeadline } from '../src/views/landing/data.ts';
import type { Block, Inline, PageDoc } from '../src/views/pageDoc.ts';
import { TRUST_PAGES } from '../src/views/trust.ts';

const REPO = 'https://github.com/KarthikSubramanian07/Dibs';
const DOC = (name: string) => `${REPO}/blob/main/docs/${name}`;

/** The result files the pages read, parsed, or null where a file is missing. */
export interface SiteData {
  headcount: unknown;
  conflicts: ConflictsDigest | null;
  fleet: FleetDigest | null;
  repo: RepoDigest | null;
  tla: unknown;
  model: unknown;
  run2: CollideRun2Digest | null;
  run3: CollideRun2Digest | null;
  bench: unknown[];
  runs: unknown;
}

function readJson(path: string): unknown {
  return existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as unknown) : null;
}

/** Reads the result files from a built site, at the addresses the live page fetches them from. */
export function loadSiteData(dist: string): SiteData {
  const measured = (path: string) => readJson(join(dist, 'data', 'measured', path));
  const index = measured('index.json') as { files?: { path?: unknown }[] } | null;
  const bench = (index?.files ?? [])
    .map((file) => file.path)
    .filter((path): path is string => typeof path === 'string' && path.startsWith('bench/'))
    .map(measured)
    .filter((doc) => doc !== null);
  return {
    headcount: measured('published/frontier_headcount.json'),
    conflicts: measured('replay/fleet/conflicts-digest.json') as ConflictsDigest | null,
    fleet: measured('replay/fleet/digest.json') as FleetDigest | null,
    repo: measured('repo/digest.json') as RepoDigest | null,
    tla: measured('tla/summary.json'),
    model: measured('model/summary.json'),
    run2: measured('collide/run2-digest.json') as CollideRun2Digest | null,
    run3: measured('collide/run3-digest.json') as CollideRun2Digest | null,
    bench,
    runs: readJson(join(dist, 'data', 'runs', 'index.json')),
  };
}

const usd = (value: number) => `$${value.toFixed(2)}`;
const times = (value: number) => `${value.toFixed(3)}x`;
const percentWhole = (fraction: number) => `${Math.round(fraction * 100)}%`;
const taskName = (task: string) => task.charAt(0).toUpperCase() + task.slice(1);
const agents = (n: number) => `${n} ${n === 1 ? 'agent' : 'agents'}`;

const p = (...parts: Inline[]): Block => ({ kind: 'p', parts });
const h2 = (text: string): Block => ({ kind: 'h2', text });
const h3 = (text: string): Block => ({ kind: 'h3', text });

/** The published bill, as a sentence and a table, or nothing when the file is missing. */
function billBlocks(data: SiteData): Block[] {
  const bill = headcount(data.headcount);
  if (!bill) return [];
  return [
    h2('The published bill'),
    p(
      `${bill.source.publisher} published “`,
      { text: bill.source.title, href: bill.source.url },
      `” on ${bill.source.date}. On its ${taskName(bill.task)} task${bill.subtitle ? ` (${bill.subtitle})` : ''} with ${bill.model}, ${agents(bill.solo.agents)} cost ${usd(bill.solo.cost)} for a ${times(bill.solo.speedup)} speedup. ${agents(bill.largest.agents)} cost ${usd(bill.largest.cost)} for ${times(bill.largest.speedup)}: ${bill.costRatio.toFixed(1)} times the bill for about the same answer. dibs exists to find out where that money goes, and to stop paying for agents that collide.`,
    ),
    {
      kind: 'table',
      caption: `${bill.source.publisher}, ${bill.model}, ${taskName(bill.task)} task`,
      head: ['Agents', 'Median speedup', 'Cost'],
      rows: bill.points.map((point) => [String(point.agents), times(point.speedup), usd(point.cost)]),
    },
  ];
}

/** The same-function share of real merge conflicts, as the home page states it. */
function conflictBlocks(data: SiteData): Block[] {
  const facts = conflictFacts(data.conflicts);
  if (!facts) return [];
  return [
    p(
      `${percentOne(facts.share)} of real merge conflicts were two changes to the same function: ${formatExact(facts.same)} of the ${formatExact(facts.parsed)} files Git could not merge, in languages dibs parses, across ${facts.repos} codebases${facts.everyMerge ? ', every merge replayed' : ''}. That function is exactly what an agent calls dibs on.`,
    ),
    ...(facts.gitClean
      ? [
          p(
            `The cost of that: when both sides changed the same function, Git still merged ${percentOne(facts.gitClean.share)} of those files cleanly (${formatExact(facts.gitClean.clean)} of ${formatExact(facts.gitClean.overlaps)}). Under dibs, the second agent's claim would have been refused for every one of them.`,
          ),
        ]
      : []),
  ];
}

/** A repeated team experiment as a table of wasted spend, when its digest exists. */
function runBlocks(digest: CollideRun2Digest | null, heading: string): Block[] {
  if (!digest || !Array.isArray(digest.arms) || digest.arms.length === 0) return [];
  const sizes = [...new Set(digest.arms.map((arm) => arm.agents))].sort((a, b) => a - b);
  const order = ['none', 'claims', 'gate', 'both'].filter((name) => digest.arms.some((arm) => arm.arm === name));
  const find = (name: string, n: number) => digest.arms.find((arm) => arm.arm === name && arm.agents === n);
  const runs = Math.min(...digest.arms.map((arm) => arm.runs));
  const largest = sizes.at(-1) ?? 0;
  const none = find('none', largest)?.wasted_share;
  const both = find('both', largest)?.wasted_share;
  return [
    h3(heading),
    ...(none && both
      ? [
          p(
            `At ${largest} agents, plain Git wasted ${percentWhole(none.mean)} of the spend and claims with the gate wasted ${percentWhole(both.mean)}, averaged over ${runs} runs each. Its predictions were written down before any agent started${digest.verdict ? `, and the verdict under that rule is “${digest.verdict}”` : ''}. Wasted spend is what an agent spent on attempts that were turned down, up to its next landing, plus what it spent after its last landing. No speedup showed.`,
          ),
        ]
      : []),
    {
      kind: 'table',
      caption: `Share of spend wasted, mean of ${runs} runs, with the lowest and highest run`,
      head: ['Arm', ...sizes.map((n) => agents(n))],
      rows: order.map((name) => [
        ARM_NAMES[name] ?? name,
        ...sizes.map((n) => {
          const share = find(name, n)?.wasted_share;
          return share ? `${percentWhole(share.mean)} (${percentWhole(share.min)} to ${percentWhole(share.max)})` : '';
        }),
      ]),
    },
  ];
}

function home(data: SiteData): PageDoc {
  const scale = scaleFacts(data.fleet, data.tla, data.repo, data.conflicts);
  return {
    title: 'dibs: a coordination protocol for teams of coding agents',
    lede: [
      'What comes after Git. dibs is a coordination protocol for coding agents: multi-agent version control for a team of agents editing one repository at the same time. Agents take function-level claims before they edit, a merge gate lands every change, and every landing carries one of the signed receipts in a hash-chained ledger.',
    ],
    blocks: [
      ...billBlocks(data),
      h2('Three rules'),
      p('Git has no concept of dibs. Agents work in parallel, blind, and find out about each other at merge time, after the tokens are spent. dibs moves that discovery to the start of the work.'),
      h3('Call dibs on a function before editing it.'),
      p('An agent claims the functions, types and methods it is about to change. A claim is exclusive and expires unless it is renewed. An agent that is refused is told who holds the function, how long the lease has left, and which free functions nearby it can take instead.'),
      h3('Nothing lands until it passes the gate.'),
      p("Landings go through one at a time. The merge gate confirms the agent holds dibs on what it changed, brings the change up to date, merges it function by function and runs the project's check on the result."),
      h3('Every landing carries a signed receipt.'),
      p('Each landing prints a receipt: what changed, which check passed and what it cost. Receipts are signed, and each one names the one before it, so the ledger cannot be edited quietly. Anyone can verify them, and this site does it in your browser.'),
      ...(scale.length > 0 || data.conflicts
        ? [h2('Measured in real histories'), ...conflictBlocks(data), { kind: 'list' as const, items: scale.map((fact) => [`${formatExact(fact.value)} ${fact.label}, ${fact.detail}.`]) }]
        : []),
      h2('Where dibs loses today'),
      {
        kind: 'list',
        items: [
          ['The core question is still open. Nothing here yet shows that a team of agents finishes more or goes faster with dibs.'],
          ['A finer lock does not cool a hot spot. Work clusters on the same hot code, so claiming functions instead of files helps less than it sounds.'],
          ['When Git cannot merge a file, dibs merges fewer of them than Mergiraf or weave. The bet is that claims stop those edits from happening at all.'],
          ['Claims do not catch behaviour. Two changes to two different functions can still break each other, and only the gate’s check can catch that.'],
          ['The gate lands one change at a time, so a busy team waits in line for it.'],
        ],
      },
      p('Every known weakness, with its evidence, is in ', { text: 'docs/HONESTY.md', href: DOC('HONESTY.md') }, '.'),
      h2('How it is built'),
      {
        kind: 'list',
        items: [
          ['dibs, in Rust: finds the functions in a file with tree-sitter, merges function by function, and verifies receipts.'],
          ['Simon, in Go: the coordinator, with claims and leases, the gate that merges, checks and lands, the signed receipts and the event stream.'],
          ['The map, in TypeScript: this site, which draws every claim, refusal and landing and checks every receipt in your browser.'],
          ['The proof and the model, in TLA+ and Python: a model checked specification of claims and landing, and a scaling model fitted to published curves.'],
        ],
      },
      p(
        'Read ',
        { text: 'the protocol', href: DOC('PROTOCOL.md') },
        ', the ',
        { text: 'architecture', href: DOC('ARCHITECTURE.md') },
        ', or the ',
        { text: 'source on GitHub', href: REPO },
        '. dibs is open source under the MIT license, built by Karthik Subramanian. Agents can start from ',
        { text: '/llms.txt', href: '/llms.txt' },
        '.',
      ),
    ],
  };
}

interface ListedRun {
  id: string;
  title: string;
  agents: number | null;
  events: number | null;
  kind: string | null;
}

function listedRuns(doc: unknown): ListedRun[] {
  const runs = (doc as { runs?: unknown } | null)?.runs;
  if (!Array.isArray(runs)) return [];
  return runs.flatMap((run: unknown): ListedRun[] => {
    const r = run as Record<string, unknown> | null;
    if (!r || typeof r['id'] !== 'string' || typeof r['title'] !== 'string') return [];
    const provenance = r['provenance'] as Record<string, unknown> | undefined;
    return [
      {
        id: r['id'],
        title: r['title'],
        agents: typeof r['agents'] === 'number' ? r['agents'] : null,
        events: typeof r['events'] === 'number' ? r['events'] : null,
        kind: typeof provenance?.['kind'] === 'string' ? provenance['kind'] : null,
      },
    ];
  });
}

function runLine(run: ListedRun): Inline[] {
  const facts = [run.kind, run.events !== null ? `${formatExact(run.events)} events` : null].filter((fact) => fact !== null).join(', ');
  return [{ text: run.title, href: `/map?run=${encodeURIComponent(run.id)}` }, facts ? ` (${facts})` : ''];
}

function map(data: SiteData): PageDoc {
  const runs = listedRuns(data.runs);
  return {
    title: 'The map',
    lede: ['The live map of a dibs coordinator: which agent holds dibs on which function, the gate with its queue, the time anyone spent blocked, and every receipt as it prints.'],
    blocks: [
      h2('What it shows'),
      p(
        'Files are lanes and functions are blocks. A gray block is free; a colored block is held by the agent of that color. When a second agent reaches for a function that is taken, the refusal shows on the map, with dashed outlines on the free functions it was offered instead. Dots under a block are agents waiting in line for it, a dashed link is a heads-up between two coupled functions held by different agents, and an outlined block is on its way through the gate. Each landing passes or fails the check and prints a signed receipt.',
      ),
      h2('Live or recorded'),
      p(
        'On the public site the map is live: Simon runs a small sandbox repository with a few scripted house bots, and a visitor can join as an agent, call dibs on a real function, and get refused by a bot that holds it. Everything there is deleted when the server restarts. Without a coordinator the map replays a recorded run instead, from the same event format.',
      ),
      ...(runs.length > 0 ? [h2('Recorded runs'), { kind: 'list' as const, items: runs.map(runLine) }] : []),
      p('The events and the HTTP API behind the map are described in ', { text: 'the protocol, sections 8 and 9', href: DOC('PROTOCOL.md') }, '.'),
    ],
  };
}

function compare(data: SiteData): PageDoc {
  const runs = listedRuns(data.runs).filter((run) => run.id === 'sim-plain' || run.id === 'sim-dibs');
  return {
    title: 'Same tasks, two ways',
    lede: ['The same agents and the same task list, run once on plain Git and once with dibs, played side by side on one clock with running totals for each.'],
    blocks: [
      h2('What you are watching'),
      p(
        'On one side, agents on plain Git edit freely and find out about each other when they merge: two changes to the same function become a conflict, and the work spent on the losing side is redone. On the other, agents call dibs first, so a collision becomes a refusal at the start of the work, and the gate lands each change in turn. The running totals count changes on the trunk, merge conflicts, landings sent back, and the tokens and dollars spent and wasted on each side.',
      ),
      ...(runs.length > 0
        ? [
            h2('The runs'),
            { kind: 'list' as const, items: runs.map(runLine) },
            p('Each run is marked with how it was made. A synthetic run comes from the simulator in web/scripts/simulate-run.ts and shows the mechanism, not a measurement. The measured team experiments are on the ', { text: 'results page', href: '/results' }, '.'),
          ]
        : []),
    ],
  };
}

function receipts(): PageDoc {
  return {
    title: 'Every change carries a receipt',
    lede: [
      'Each landing prints one: what changed, which check passed, what it cost. Each is signed, and each names the one before it, so the ledger cannot be edited quietly. Replit shows the cost of each checkpoint; a receipt shows the cost of each change, names the agent that made it, and signs it.',
    ],
    blocks: [
      h2('What a receipt holds'),
      p(
        'A receipt records its sequence number, the time, the agent and its stated intent, the trunk before and after, the functions the change touched, the check that ran with its result and duration, the model, tokens and dollars the agent reported, and how many of its landings the gate turned down since its last receipt. Simon signs it with Ed25519, and it carries the hash of the receipt before it, so the receipts form one chain from the first landing to the last.',
      ),
      h2('Checked in your browser'),
      p(
        'This page checks every ticket with the same Rust verifier the command line uses, compiled to WebAssembly. It never claims a check it did not run: without the verifier the tickets are stamped not checked, and the page says why. The command ',
        { code: 'dibs receipt verify LEDGER --pubkey KEY' },
        ' does the same check from a terminal.',
      ),
      h2('Try to forge it'),
      p('Change any field of a receipt on this page and watch the check fail: its hash and signature were made from the original, so the verifier notices.'),
      p('The format is in ', { text: 'the protocol, section 7', href: DOC('PROTOCOL.md') }, ', and the shared test vectors in spec/vectors pin it for both implementations.'),
    ],
  };
}

function results(data: SiteData): PageDoc {
  const tla = tlaHeadline(data.tla);
  const laws = heldOutHeadline(data.model);
  const bench = benchHeadline(data.bench);
  return {
    title: 'Results',
    lede: ['What the experiments have measured so far, read straight from the files they write. A result whose file does not exist yet shows no number until it does.'],
    blocks: [
      h2('Measured so far'),
      ...(data.conflicts ? [h3('How often real merge conflicts sit in one function'), ...conflictBlocks(data)] : []),
      ...runBlocks(data.run3, 'Real agents, with and without dibs: sixteen agents'),
      ...runBlocks(data.run2, 'Real agents, with and without dibs: four and eight agents'),
      ...(tla ? [h3('The protocol, model checked'), p(`${tla.expected} of ${tla.total} TLC configurations of the TLA+ model of claims, the gate and leases came out as they must, within their bounds.`)] : []),
      ...(laws.length > 0
        ? [
            h3('The scaling model on a point it was not shown'),
            p(`Median absolute error when each law predicts the 32 agent point from the smaller teams: ${laws.map((law) => `${law.law} ${law.medianPct.toFixed(1)}%`).join(', ')}. The model is derived, and it does not beat a naive baseline on held out points.`),
          ]
        : []),
      ...(bench ? [h3('The benchmark judge'), p(`${bench.passed} of ${bench.total} benchmark runs passed the task's own public check. There is no official score: the judge refused the free runner.`)] : []),
      h2('Method and provenance'),
      p(
        'Every result file in the repository records the command, the commit and the date that made it. The methods, the full tables and the caveats are in ',
        { text: 'docs/RESULTS.md', href: DOC('RESULTS.md') },
        ', and what each result does and does not show is in ',
        { text: 'docs/HONESTY.md', href: DOC('HONESTY.md') },
        '.',
      ),
    ],
  };
}

function model(data: SiteData): PageDoc {
  const laws = heldOutHeadline(data.model);
  return {
    title: 'More agents, less speedup',
    lede: [
      'A team of agents is held back by two things: work that has to wait its turn, and work spent staying consistent with each other. The model on this page draws speedup against the number of agents under both, with a slider for each.',
    ],
    blocks: [
      h2('The model'),
      p(
        'Contention is the share of the work that has to go one at a time, like landings through a gate. Coupling is the work each agent spends keeping up with the others, which grows with the size of the team. With neither, speedup grows with the team. With both, it peaks and then falls: past some size, another agent makes the team slower.',
      ),
      ...billBlocks(data).filter((block) => block.kind !== 'h2'),
      ...(laws.length > 0 ? [h2('How well it predicts'), p(`Fitted to the smaller teams, the laws miss the 32 agent point by a median of ${laws.map((law) => `${law.medianPct.toFixed(1)}% (${law.law})`).join(', ')}.`)] : []),
      p('The derivation and the fits are in ', { text: 'docs/MODEL.md', href: DOC('MODEL.md') }, '.'),
    ],
  };
}

/** The text of a page, or null for a route this file does not know. */
export function pageDoc(route: RouteInfo, data: SiteData): PageDoc {
  switch (route.id) {
    case 'home':
      return home(data);
    case 'chart':
      return map(data);
    case 'compare':
      return compare(data);
    case 'receipts':
      return receipts();
    case 'results':
      return results(data);
    case 'model':
      return model(data);
    case 'about':
    case 'contact':
    case 'privacy':
      return TRUST_PAGES[route.id];
  }
}

/** The not found page. */
export const NOT_FOUND: PageDoc = {
  title: 'Nobody has dibs on this page.',
  lede: ['There is nothing at this address. It may have moved, or it never existed.'],
  blocks: [
    h2('Where to go instead'),
    {
      kind: 'list',
      items: [
        [{ text: 'The home page', href: '/' }, ', which says what dibs is.'],
        [{ text: '/llms.txt', href: '/llms.txt' }, ', a short guide to this site and to dibs for agents.'],
        [{ text: '/sitemap.xml', href: '/sitemap.xml' }, ', every page of this site.'],
      ],
    },
  ],
};

/** One line per page for llms.txt: the page's Markdown copy and what it holds. */
const PAGE_NOTES: Record<RouteInfo['id'], string> = {
  home: 'what dibs is, the published bill it starts from, the three rules, measured results and where it loses today',
  chart: 'the live map: who holds dibs on which function, the gate, and the recorded runs it can replay',
  compare: 'the same tasks on plain Git and with dibs, side by side',
  receipts: 'what a receipt holds, how the hash chain and signatures are checked, and how to verify a ledger',
  results: 'every measured result, read from the result files, with method and provenance',
  model: 'the scaling model of speedup against team size, and the published measurements it is fitted to',
  about: 'what dibs is, who builds it, its four parts, and where results and weaknesses are documented',
  contact: 'how to reach the project: GitHub Issues and the repository',
  privacy: 'what the site and the coordinator store and log',
};

/**
 * /llms.txt, in the format of https://llmstxt.org: an H1, a blockquote
 * summary, a Base URL line, details under H3 headings (H1 and H2 are
 * reserved), then H2 sections that are lists of links. Every endpoint and
 * command below is in docs/PROTOCOL.md sections 9 and 10.
 */
export function llmsTxt(siteUrl: string, routes: readonly RouteInfo[]): string {
  const raw = (path: string) => `https://raw.githubusercontent.com/KarthikSubramanian07/Dibs/main/${path}`;
  const pages = routes.map((route) => `- [${route.id === 'home' ? 'Home' : route.label}](${markdownPath(route.path)}): ${PAGE_NOTES[route.id]}`);
  return `# dibs

> dibs is an open source coordination protocol for coding agents: multi-agent version control for a team of agents editing one Git repository at the same time. Agents take function-level claims ("call dibs") before they edit, a merge gate lands one change at a time after the project's own check passes, and every landing gets a signed, hash-chained receipt that records what it cost. MIT license, built by Karthik Subramanian, protocol version 0.1.

Base URL: ${siteUrl}/

dibs has three parts an agent touches. The \`dibs\` command line tool (Rust) indexes functions with tree-sitter, merges function by function and verifies receipts. The coordinator \`simon\` (Go) holds the claims and leases, runs the gate, signs receipts, and serves an HTTP API, an MCP endpoint and an event stream. This site shows the live map. The protocol document is the contract between them. Every page of this site is also available as Markdown: request it with \`Accept: text/markdown\`, or add \`.md\` as in the links below.

### When to use dibs

- Several coding agents edit one repository at the same time, and you want them to find out about each other before they spend tokens, not at merge time.
- You want function-level claims before editing: an agent claims the functions, types or methods it will change, and an agent that is refused is told who holds them, how long the lease has left, and which free functions nearby it can take instead.
- You want a landing gate: changes reach the trunk one at a time, merged function by function onto the current trunk, and only when the project's own check passes on the merged result.
- You want a signed, hash-chained receipt for every landed change: who made it, what it touched, which check passed, and what it cost in tokens and dollars.

### When not to use it

- One agent, or people working at a human pace. Plain Git is enough.
- You need a team of agents to finish faster. Nothing measured so far shows that dibs makes a team faster, and the scaling model predicts it does not, by much, on the published Git task.
- Most of your conflicts are two edits to the same function that must both land. dibs refuses the second claim instead of merging, and on real conflicts its merge engine merges fewer files than Mergiraf or weave.
- You need protection from changes that break each other across functions, such as a changed signature and a new caller. Claims do not catch that; only the gate's check can, if it covers it.
- Your check is slow and your team is large. The gate lands one change at a time, so landings wait in line.
- Your code is not in C, Python, Rust, Go, JavaScript or TypeScript, the languages dibs parses today, or you need one coordinator across many repositories, which is not built.

### How an agent calls it

Start a coordinator on a bare repository with the check that guards the trunk:

\`\`\`sh
simon --repo repo.git --check 'make test' --listen 127.0.0.1:8080
\`\`\`

From a shell, with \`DIBS_URL\`, \`DIBS_AGENT\` and \`DIBS_TOKEN\` set (\`dibs join\` prints them):

\`\`\`sh
dibs join NAME
dibs map [PATH]
dibs call ENTITY... -m INTENT [--wait [SECONDS]]
dibs who ENTITY
dibs release ENTITY...
dibs sync
dibs land [-m MESSAGE]
dibs receipt verify LEDGER --pubkey KEY
\`\`\`

An entity is a full id such as \`shop.py#fn:price\`, or a short \`name\` or \`path:name\` when that is unambiguous. In Claude Code, \`dibs hook pre-edit\` blocks edits to functions the agent holds no dibs on.

Over HTTP, JSON under \`/v1\`, with the bearer token from joining:

- \`POST /v1/agents\` with \`{name, model}\` joins and returns \`{agent, token, color}\`. \`DELETE /v1/agents/{agent}\` leaves and releases every claim.
- \`POST /v1/claims\` with \`{entities, intent, wait}\` answers 200 granted, 409 denied (with the reason, the holders and suggestions), or 202 queued. \`DELETE /v1/claims\` with \`{entities}\` releases.
- \`POST /v1/lands\` with \`{commit, keep}\` answers 200 landed, with the receipt, or 422 rejected, with the reason.
- \`GET /v1/map\`, \`GET /v1/who?entity=\`, \`GET /v1/receipts\`, \`GET /v1/pubkey\`, \`GET /v1/events\` (server-sent events), \`GET /v1/stats\`, \`GET /v1/budget\` and \`GET /v1/healthz\` read the state.
- \`POST /mcp\` is a Model Context Protocol endpoint (streamable HTTP) with the tools \`dibs_map\`, \`dibs_call\`, \`dibs_release\`, \`dibs_who\` and \`dibs_land\`. Tools that act as an agent need \`Authorization: Bearer <token>\` on the connection.

This site runs \`simon house\`, a public demo on a temporary sandbox. There a visitor can join, call dibs and land through \`POST /v1/house/land\` with \`{entity}\`, but cannot send commits: \`POST /v1/lands\` and \`POST /v1/cost\` answer 403, and \`/mcp\` answers 501. \`GET /v1/house\` lists the house rules and limits.

## Pages

${pages.join('\n')}

## Docs

- [The protocol](${raw('docs/PROTOCOL.md')}): entities, claims, landing, receipts, events, the HTTP API and the command line, version 0.1
- [Architecture](${raw('docs/ARCHITECTURE.md')}): the four parts, why each language, and how a landing flows
- [Honesty](${raw('docs/HONESTY.md')}): what is measured, derived or only a plan, and every known weakness
- [Results](${raw('docs/RESULTS.md')}): methods and full tables for every measured result
- [README](${raw('README.md')}): quick start, results and the repository layout

## Optional

- [Scaling model](${raw('docs/MODEL.md')}): the derivation behind the model page
- [Source code](https://github.com/KarthikSubramanian07/Dibs): the repository, MIT license
- [Issues](https://github.com/KarthikSubramanian07/Dibs/issues): questions, bugs and weaknesses
- [Sitemap](sitemap.xml): every page of this site
`;
}

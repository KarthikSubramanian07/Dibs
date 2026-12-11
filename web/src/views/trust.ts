/**
 * The text of the about, contact and privacy pages. The views render it,
 * and the build writes it into the page shells and the Markdown copies, so
 * every reader gets the same words. Keep every sentence true of the code:
 * the privacy page in particular describes what the site and Simon
 * actually store and log (web/src/components/Shell.tsx, src/chart/TryIt.tsx,
 * src/present/PresentMap.tsx, simon/api/log.go, simon/house/).
 */

import type { PageDoc } from './pageDoc.ts';

const REPO = 'https://github.com/KarthikSubramanian07/Dibs';
const ISSUES = `${REPO}/issues`;
const DOC = (name: string) => `${REPO}/blob/main/docs/${name}`;

export const ABOUT: PageDoc = {
  title: 'About dibs',
  lede: [
    'dibs is an open source coordination protocol for coding agents. Before an agent edits, it calls dibs on the functions it is about to change, so every other agent can see who holds what. A merge gate lands one change at a time and runs the project’s own check on the merged result. Every landing carries a signed, hash-chained receipt that names the agent, the check that passed and what the change cost.',
  ],
  blocks: [
    { kind: 'h2', text: 'Who builds it' },
    {
      kind: 'p',
      parts: [
        'dibs is built by Karthik Subramanian, a UC Berkeley EECS student. It is open source under the MIT license. The code, the experiments, the result files and this site all live in one public repository: ',
        { text: 'github.com/KarthikSubramanian07/Dibs', href: REPO },
        '.',
      ],
    },
    { kind: 'h2', text: 'The four parts' },
    {
      kind: 'list',
      items: [
        ['dibs, in Rust: the command line tool and core library. It finds the functions in a file with tree-sitter, works out which ones a change touches, merges function by function, and verifies receipts.'],
        ['Simon, in Go: the coordinator. It holds the claims and their leases, runs the gate that merges, checks and lands, signs the receipts, and streams every event.'],
        ['The map, in TypeScript: this site. It draws every claim, refusal and landing, live or from a recording, and checks every receipt in your browser with the same Rust verifier compiled to WebAssembly.'],
        ['The proof and the model, in TLA+ and Python: a TLA+ model of claims and landing checked by TLC, and a scaling model fitted to published measurements.'],
      ],
    },
    {
      kind: 'p',
      parts: [
        'The ',
        { text: 'protocol document', href: DOC('PROTOCOL.md') },
        ' is the contract between the parts, and the ',
        { text: 'architecture notes', href: DOC('ARCHITECTURE.md') },
        ' explain why each part is written in the language it is.',
      ],
    },
    { kind: 'h2', text: 'Results and their weaknesses' },
    {
      kind: 'p',
      parts: [
        'Every number on this site is read from a result file in the repository when the site is built, and each file records how it was made. What is measured, what is only derived, what is still a plan, and every weakness known so far are written down in ',
        { text: 'docs/HONESTY.md', href: DOC('HONESTY.md') },
        '. The methods and the full tables are in ',
        { text: 'docs/RESULTS.md', href: DOC('RESULTS.md') },
        ', and the measured numbers are on the ',
        { text: 'results page', href: '/results' },
        '.',
      ],
    },
    {
      kind: 'p',
      parts: [
        'If you find a weakness that page does not list, it belongs there. The ',
        { text: 'contact page', href: '/contact' },
        ' says how to report it.',
      ],
    },
  ],
};

export const CONTACT: PageDoc = {
  title: 'Contact',
  lede: [
    'dibs is one person’s open source project. There is no company, office or phone line behind it, and this site publishes no email address. The way to reach the project is through its public repository on GitHub.',
  ],
  blocks: [
    { kind: 'h2', text: 'Questions, bugs and ideas' },
    {
      kind: 'p',
      parts: [
        'Open an issue at ',
        { text: 'github.com/KarthikSubramanian07/Dibs/issues', href: ISSUES },
        '. Issues are public, so the next person with the same question finds the answer too. Say what you ran, what you expected and what happened. If it is about the coordinator, include the answer of ',
        { code: 'GET /v1/healthz' },
        ', which names the version and commit that answered.',
      ],
    },
    { kind: 'h2', text: 'A weakness in the results' },
    {
      kind: 'p',
      parts: [
        'If a result on this site overstates what it shows, or you know of a weakness that ',
        { text: 'docs/HONESTY.md', href: DOC('HONESTY.md') },
        ' does not list, open an issue. That page asks for exactly this, and a confirmed weakness is added to it.',
      ],
    },
    { kind: 'h2', text: 'Security problems' },
    {
      kind: 'p',
      parts: [
        'If you find something that should not be public before it is fixed, such as a way to forge a receipt or to land a change around the gate, open an issue that says you have a security report, without the details, and ask for a private way to send them.',
      ],
    },
    { kind: 'h2', text: 'Changes to the code' },
    {
      kind: 'p',
      parts: [
        'Pull requests are welcome on ',
        { text: 'the repository', href: REPO },
        '. The ',
        { text: 'protocol document', href: DOC('PROTOCOL.md') },
        ' is the contract every part follows, so a change in behaviour starts there.',
      ],
    },
  ],
};

export const PRIVACY: PageDoc = {
  title: 'Privacy',
  lede: [
    'This page says what this site and its coordinator, Simon, keep about you, which is very little. There are no accounts, no sign in, no cookies, no analytics, and no advertising or tracking scripts.',
  ],
  blocks: [
    { kind: 'h2', text: 'What your browser keeps' },
    {
      kind: 'list',
      items: [
        [
          'If you use the theme switch, your choice of light or dark is saved in your browser’s local storage under ',
          { code: 'dibs-theme' },
          ', so the next visit opens in the same theme. It never leaves your browser.',
        ],
        [
          'If you join the live map as an agent, the name you chose, the agent id, its colour and the token that lets you act as that agent are saved in your browser’s session storage under ',
          { code: 'dibs-visitor' },
          ' (or ',
          { code: 'dibs-present-seat' },
          ' in presentation mode). Session storage belongs to the tab and is gone when you close it.',
        ],
      ],
    },
    { kind: 'h2', text: 'What the live map shares' },
    {
      kind: 'p',
      parts: [
        'Joining the map sends the name you type and the fixed text “a person, from the web page” as your model. That name, and every function you call dibs on, release or land, is shown on the public map to everyone watching, and is written to the coordinator’s event log and receipt ledger. The house keeps all of this in a temporary sandbox and deletes it, the sandbox, the ledger and the event log included, when the server process stops. A visitor who stays silent is made to leave after a while, which releases their claims; ',
        { code: 'GET /v1/house' },
        ' reports how long, as ',
        { code: 'visitor_idle_ms' },
        '. Pick a name you are happy for strangers to see.',
      ],
    },
    { kind: 'h2', text: 'What the server logs' },
    {
      kind: 'p',
      parts: [
        'Simon writes one log line for each request that changes something, such as joining, calling dibs, releasing or landing, and for each request that fails with a server error: the method, the path, the status, how long it took, and the network address the request came from. Page views and other reads are not logged at the level the public site runs at. Request bodies and tokens are never logged. When an idle visitor is removed, the log names that agent. To enforce its rate limits, the house counts requests per client address in memory, and forgets them when the process stops.',
      ],
    },
    {
      kind: 'p',
      parts: [
        'The site runs on Replit, which operates the servers and the network in front of them and may keep its own records of traffic under its own terms. The log lines above go to the server’s output, which Replit holds for the deployment.',
      ],
    },
    { kind: 'h2', text: 'What the site loads' },
    {
      kind: 'p',
      parts: [
        'Every script, style sheet, font and data file comes from this site itself. The fonts (Inter, Bricolage Grotesque and Geist Mono) are served from here, not from a font service, so loading a page tells no third party that you visited. Links to GitHub and to the published sources open those sites only when you follow them.',
      ],
    },
    { kind: 'h2', text: 'Questions and changes' },
    {
      kind: 'p',
      parts: [
        'This page is part of the public repository, so every change to it is in the Git history. Questions go to ',
        { text: 'GitHub Issues', href: ISSUES },
        '.',
      ],
    },
  ],
};

export const TRUST_PAGES = { about: ABOUT, contact: CONTACT, privacy: PRIVACY } as const;

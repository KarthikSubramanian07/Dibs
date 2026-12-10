/**
 * Hand-written result files for testing the charts. The site ships with no
 * results until the experiments produce them, so the tests and the
 * screenshot script serve these in their place. Every one is marked
 * synthetic, which puts the SIMULATED stamp on whatever draws it.
 */

import { readFileSync } from 'node:fs';

import type { Page } from '@playwright/test';

const NAMES = ['collisions', 'conflicts', 'summary', 'model'] as const;

/** Answers requests for result files on this page with the fixtures. */
export async function serveResultFixtures(page: Page): Promise<void> {
  await page.route('**/data/results/*.json', async (route) => {
    const name = new URL(route.request().url()).pathname.split('/').pop() ?? '';
    if (name === 'index.json') {
      await route.fulfill({ json: { files: NAMES.map((item) => `${item}.json`) } });
      return;
    }
    const match = NAMES.find((item) => `${item}.json` === name);
    if (!match) {
      await route.fulfill({ status: 404, body: 'Not found' });
      return;
    }
    const body = readFileSync(new URL(`./fixtures/results/${match}.json`, import.meta.url), 'utf8');
    await route.fulfill({ contentType: 'application/json', body });
  });
}

const ALPHA = 'src/a.c#fn:alpha';
const BETA = 'src/a.c#fn:beta';
const GAMMA = 'src/b.c#fn:gamma';

/**
 * Stands in for a coordinator on this page: the `/v1` routes the site reads,
 * answered with the field names maitred writes. It is a stand-in, not the
 * daemon. It shows that the site follows that wire format, and nothing about
 * the daemon itself.
 *
 * The map is taken at event 2, with agent-1 holding alpha. The stream then
 * sends three events: agent-2 gets beta, agent-1 edits alpha, and agent-2 is
 * denied alpha. The stream ends after them, as a dropped connection would,
 * and later connections get nothing new.
 */
export async function serveCoordinator(page: Page): Promise<void> {
  const fn = (id: string, start: number, end: number) => {
    const [path = '', rest = ''] = id.split('#');
    return { id, path, kind: 'fn', name: rest.slice(3), start_line: start, end_line: end, start_byte: 0, end_byte: 0, sig_hash: 'b3:00', body_hash: 'b3:00', refs: [] as string[] };
  };
  const holder = { agent: 'agent-1', intent: 'Tidy alpha', expires: '2026-12-10T08:02:00.000Z' };
  const map = {
    trunk: '4f2a9c1d',
    branch: 'main',
    index_rev: '4f2a9c1d',
    seq: 2,
    lease_ms: 120000,
    entities: [
      { ...fn(ALPHA, 1, 40), holder },
      { ...fn(BETA, 42, 60), holder: null },
      { ...fn(GAMMA, 1, 25), holder: null },
    ],
    edges: [{ from: ALPHA, to: GAMMA }],
    holders: [{ agent: 'agent-1', entity: ALPHA, intent: 'Tidy alpha', granted: '2026-12-10T08:00:00.000Z', expires: '2026-12-10T08:02:00.000Z' }],
    queue: [],
    agents: [
      { agent: 'agent-1', model: 'model-a', color: 0, joined: '2026-12-10T07:59:00.000Z' },
      { agent: 'agent-2', model: 'model-a', color: 1, joined: '2026-12-10T07:59:30.000Z' },
    ],
  };
  const events = [
    { seq: 3, ts: '2026-12-10T08:00:10.000Z', type: 'claim.granted', agent: 'agent-2', entities: [BETA], data: { intent: 'Speed up beta', lease_ms: 120000 } },
    { seq: 4, ts: '2026-12-10T08:00:11.000Z', type: 'edit', agent: 'agent-1', entities: [ALPHA], data: { path: 'src/a.c', entity: ALPHA, added: 4, removed: 1 } },
    {
      seq: 5,
      ts: '2026-12-10T08:00:12.000Z',
      type: 'claim.denied',
      agent: 'agent-2',
      entities: [ALPHA],
      data: { intent: 'Also alpha', holders: [{ entity: ALPHA, ...holder }], suggestions: [GAMMA] },
    },
  ];
  let connections = 0;

  await page.route('**/v1/**', async (route) => {
    const url = new URL(route.request().url());
    switch (url.pathname) {
      case '/v1/healthz':
        return route.fulfill({ json: { ok: true, trunk: map.trunk, seq: 5, receipts: 0 } });
      case '/v1/map':
        return route.fulfill({ json: map });
      case '/v1/pubkey':
        return route.fulfill({ json: { alg: 'ed25519', key_id: 'stand-in', public_key: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=' } });
      case '/v1/receipts':
        return route.fulfill({ json: { receipts: [] } });
      case '/v1/events': {
        const first = connections === 0;
        connections += 1;
        const after = Number(url.searchParams.get('after') ?? '0');
        const lines = first ? events.filter((event) => event.seq > after).map((event) => `id: ${event.seq}\ndata: ${JSON.stringify(event)}\n\n`) : [];
        return route.fulfill({ contentType: 'text/event-stream', body: `: maitred events\n\n${lines.join('')}` });
      }
      default:
        return route.fulfill({ status: 404, json: { error: { code: 'not_found', message: `no such route: ${url.pathname}` } } });
    }
  });
}

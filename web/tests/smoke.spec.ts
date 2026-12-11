/**
 * Browser tests against the built site. Every route must load from static
 * files alone with nothing on the console, at a desktop and a phone size.
 * The rest checks the one thing each view exists to do.
 */

import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { type Page, expect, test } from '@playwright/test';

import { ROUTES } from '../src/routes.ts';
import { serveCoordinator, serveResultFixtures } from './fixtures.ts';

const VERIFIER_BUILT = existsSync(fileURLToPath(new URL('../src/wasm/dibs_wasm/dibs_wasm.js', import.meta.url)));

/** Collects everything a page complains about. */
function watch(page: Page): string[] {
  const problems: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error' || message.type() === 'warning') problems.push(`${message.type()}: ${message.text()}`);
  });
  page.on('pageerror', (error) => problems.push(`uncaught: ${error.message}`));
  page.on('requestfailed', (request) => problems.push(`failed request: ${request.url()}`));
  page.on('response', (response) => {
    if (response.status() >= 400) problems.push(`${response.status()}: ${response.url()}`);
  });
  return problems;
}

async function overflow(page: Page): Promise<number> {
  return page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
}

for (const size of [
  { name: 'desktop', width: 1280, height: 720 },
  { name: 'phone', width: 390, height: 844 },
]) {
  for (const route of ROUTES) {
    test(`${route.path} loads clean on a ${size.name}`, async ({ page }) => {
      await page.setViewportSize(size);
      const problems = watch(page);
      await page.goto(route.path, { waitUntil: 'networkidle' });
      await expect(page).toHaveTitle(route.title);
      await expect(page.locator('main h1')).toHaveCount(1);
      expect(await overflow(page)).toBeLessThanOrEqual(0);
      expect(problems).toEqual([]);
    });
  }
}

test('each route is a real file with its own metadata', async ({ request }) => {
  for (const route of ROUTES) {
    const response = await request.get(route.path);
    expect(response.status()).toBe(200);
    const html = await response.text();
    expect(html).toContain(`<title>${route.title}</title>`);
    expect(html).toMatch(new RegExp(`<link rel="canonical" href="https?://[^"]+${route.path === '/' ? '/' : route.path}"`));
  }
  expect((await request.get('/robots.txt')).status()).toBe(200);
  expect(await (await request.get('/sitemap.xml')).text()).toContain('/receipts</loc>');
  expect((await request.get('/og.png')).headers()['content-type']).toBe('image/png');
});

test('an unknown address answers 404 with a way home', async ({ page }) => {
  const response = await page.goto('/no-such-page');
  expect(response?.status()).toBe(404);
  await expect(page.getByRole('heading', { name: 'Nobody has dibs on this page.' })).toBeVisible();
  await page.getByRole('link', { name: 'Go to the home page' }).click();
  await expect(page.getByRole('heading', { level: 1 })).toContainText('One agent: $5.25.');
});

test('the home page leads with the published bill, replays the real mechanism and states the three rules', async ({ page }) => {
  const problems = watch(page);
  await page.goto('/');
  await expect(page.getByRole('img', { name: 'dibs' }).first()).toBeVisible();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(/One agent: \$5\.25\.\s*Thirty-two agents: \$202\.75\.\s*Same answer\./);
  const hero = page.locator('.hero');
  for (const text of ['1.269x', '1.287x']) await expect(hero.getByText(text, { exact: true })).toBeVisible();
  await expect(hero.getByRole('link', { name: /Throwing Headcount at the Problem/ })).toHaveAttribute('href', /frontier\.replit\.com/);
  await expect(hero.locator('.hero__claim')).toHaveText('What comes after Git.');
  // The scale, each number read from a file and naming it.
  const scale = page.locator('.scale');
  await expect(scale.locator('.scale__item--merges .scale__value')).toHaveText(/^\d{1,3}(,\d{3})+$/);
  await expect(scale.locator('.scale__item--merges .scale__file')).toHaveText('results/replay/fleet/summary.json');
  await expect(scale.locator('.scale__item--states .scale__file')).toHaveText('results/tla/summary.json');
  await expect(scale.locator('.scale__item--tests .scale__value')).toHaveText(/^\d/);
  // The losses, in one place, linked to the full list.
  const losses = page.locator('.losses');
  await expect(losses.getByRole('heading', { level: 2 })).toHaveText('Where it loses today.');
  await expect(losses).toContainText('not measured by anything on this site');
  await expect(losses.getByRole('link', { name: 'docs/HONESTY.md' })).toHaveAttribute('href', /docs\/HONESTY\.md$/);
  await expect(losses.locator('.engines__bars li')).toHaveCount(3);
  // The same-function share of real conflicts, a percentage that names its file, and its cost among the losses.
  const conflict = page.locator('.conflict');
  await expect(conflict.locator('.conflict__value')).toHaveText(/^\d{1,3}\.\d%$/);
  await expect(conflict.getByRole('link', { name: 'results/replay/fleet/conflicts.json' })).toBeVisible();
  await expect(losses).toContainText('A claim can hold up work Git would have merged.');
  await expect(losses.locator('.surface__table tbody tr')).toHaveCount(4);
  // The corrected figure leads, with the preregistered one beside it where they differ.
  const numpy = losses.locator('.surface__table tbody tr', { hasText: 'NumPy' });
  await expect(numpy.locator('td').nth(1)).toHaveText(/^\d+\d+ preregistered$/);
  // The repository table says it is a different measure.
  await expect(page.locator('.share .share__measure')).toContainText('A different measure from the task table');
  // The team experiment, every arm, one run per cell, and no card above or below it that says it has not run.
  // The sixteen-agent run leads and the eight-agent run follows it.
  const collides = page.locator('.collide');
  await expect(collides).toHaveCount(2);
  for (const [i, name] of [[0, 'Run 3'], [1, 'Run 2']] as const) {
    const collide = collides.nth(i);
    await expect(collide.locator('.collide__value')).toHaveText(/^\d{1,3}% to \d{1,3}%$/);
    await expect(collide.locator('.collide__table tbody tr')).toHaveCount(4);
    await expect(collide).toContainText(name);
  }
  await expect(page.locator('.results .cards > li')).toHaveCount(3);
  // The codebase count says exactly what was replayed, and names its file.
  await expect(scale.locator('.scale__item--codebases .scale__label')).toHaveText('codebases replayed');
  await expect(scale.locator('.scale__item--codebases .scale__file')).toHaveText('results/replay/fleet/conflicts.json');
  // The repository table opens collapsed, and opens in full on request.
  const share = page.locator('.share');
  const shown = await share.locator('.share__table tbody tr').count();
  expect(shown).toBeLessThanOrEqual(9);
  await share.getByRole('button', { name: /^Show all \d+ codebases$/ }).click();
  await expect(share.locator('.share__table tbody tr')).not.toHaveCount(shown);
  // The order a reader meets the sections in.
  const order = await page.locator('.landing > section[aria-labelledby]').evaluateAll((sections) => sections.map((s) => s.getAttribute('aria-labelledby')));
  expect(order).toEqual(['hero-title', 'rules-title', 'try-title', 'results-title', 'replit-title', 'built-title', 'share-title', 'losses-title']);
  // Built on Replit: four things the app uses there, each linked to the file that shows it.
  const replit = page.locator('.replit');
  await expect(replit.getByRole('heading', { level: 2 })).toHaveText('A builder should never have to debug a merge.');
  await expect(replit.locator('.replit__list > li')).toHaveCount(4);
  await expect(replit.getByRole('link', { name: '.replit', exact: true })).toHaveAttribute('href', /\/blob\/main\/\.replit$/);
  await expect(replit.getByRole('link', { name: 'dibs-vc.replit.app' })).toHaveAttribute('href', 'https://dibs-vc.replit.app');
  // The hero is the recorded house run, held still under reduced motion: files, functions, holders, the gate and a receipt.
  const stage = page.locator('.hero__stage');
  await expect(stage.locator('.mech__file')).toHaveCount(4);
  await expect(stage.locator('.mech__fn.is-held').first()).toBeVisible();
  await expect(stage.getByRole('region', { name: 'The gate' })).toBeVisible();
  await expect(stage.locator('.mech__receipt')).toContainText('No.');
  const caption = page.locator('.hero__caption');
  for (const text of ['scripted bots', 'small demo repository', 'parse check']) await expect(caption).toContainText(text);
  // The three rules, once, in the band.
  const band = page.locator('.band');
  await expect(band.getByRole('heading', { level: 2 })).toHaveText('Git has no concept of dibs.');
  await expect(band.locator('.rules > li')).toHaveCount(3);
  await expect(page.getByText('Git has no concept of dibs.')).toHaveCount(1);
  await expect(page.getByRole('link', { name: 'Join the live map as an agent' }).first()).toBeVisible();
  expect(problems).toEqual([]);
});

test('the home page says not run yet, and shows no number, for every result whose file is missing', async ({ page }) => {
  await page.route('**/data/measured/index.json', (route) => route.fulfill({ json: { files: [] } }));
  await page.goto('/');
  const cards = page.locator('.cards > li');
  await expect(cards).toHaveCount(4);
  await expect(page.locator('.card--pending')).toHaveCount(4);
  await expect(cards.locator('.card__big:not(.card__big--pending)')).toHaveCount(0);
  await expect(page.locator('.share .pending')).toContainText('Not run yet');
  await expect(page.locator('.scale__item')).toHaveCount(0);
  await expect(page.locator('.conflict')).toHaveCount(0);
  await expect(page.locator('.share__table')).toHaveCount(0);
  await expect(page.locator('.curves')).toHaveCount(0);
  await expect(page.locator('.engines .pending')).toContainText('Not run yet');
  await expect(page.locator('.engines__bars')).toHaveCount(0);
  await expect(page.locator('.overlap .pending')).toContainText('Being measured');
});

test('the home page ranks the replayed repositories, filters them and draws the chosen one', async ({ page }) => {
  const problems = watch(page);
  await page.goto('/');
  const table = page.locator('.share .share__table');
  const rows = table.locator('tbody tr');
  await expect(rows.first()).toBeVisible();
  const total = await rows.count();
  expect(total).toBeGreaterThan(0);
  // Ranked: agents at one in two by function never rise going down the table.
  const key = (await table.locator('tbody td.is-key').allInnerTexts()).map((text) => Number.parseInt(text, 10));
  expect(key).toEqual([...key].sort((a, b) => b - a));
  await page.getByRole('searchbox', { name: 'Find a repository' }).fill('numpy');
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText('numpy/numpy');
  await page.getByRole('button', { name: 'numpy/numpy' }).click();
  await expect(page.locator('.curves__key')).toContainText('numpy by function');
  await page.getByRole('searchbox', { name: 'Find a repository' }).fill('no such repository');
  await expect(table).toContainText('No replayed repository matches');
  await page.getByRole('searchbox', { name: 'Find a repository' }).fill('');
  await page.getByRole('button', { name: 'Name', exact: true }).click();
  await expect(rows).toHaveCount(total);
  await expect(page.locator('.share__method').first().getByRole('link', { name: /docs\/MODEL\.md/ })).toHaveAttribute('href', /docs\/MODEL\.md/);
  // The engines, as they came out: dibs is drawn and trails.
  const bars = page.locator('.engines__bars li');
  await expect(bars).toHaveCount(3);
  await expect(page.locator('.engines__text')).toContainText('dibs trails');
  expect(problems).toEqual([]);
});

test('the map replays a run: claims, a denial with suggestions, the gate, agents and a receipt', async ({ page }) => {
  await page.goto('/map?run=sim-dibs&t=137');
  await expect(page.locator('.runbar .stamp')).toHaveText('Simulated');
  await expect(page.locator('.board__chart .chart__seat')).toHaveCount(150);
  await expect(page.locator('.board__chart .chart__seat.is-held').first()).toBeVisible();
  const denial = page.locator('.chart__note--denial');
  await expect(denial).toContainText('Already called');
  await expect(denial).toContainText('instead');
  await expect(page.locator('.chart__suggest').first()).toBeVisible();
  await expect(page.locator('.pass__stage')).toHaveCount(4);
  await expect(page.locator('.agents__table tbody tr')).toHaveCount(8);
  await expect(page.locator('.printer .ticket')).toContainText('No.');
  await expect(page.locator('.ticker__line').first()).toBeVisible();

  // The scrubber moves the whole board.
  const landedBefore = await page.locator('.agents__table tfoot td').first().innerText();
  await page.getByLabel('Position in the run').fill('400000');
  await expect(page.locator('.agents__table tfoot td').first()).not.toHaveText(landedBefore);

  // Play runs the clock.
  const time = page.locator('.transport__time');
  const before = await time.innerText();
  await page.getByRole('button', { name: 'Play', exact: true }).click();
  await expect(time).not.toHaveText(before);
  await page.getByRole('button', { name: 'Pause' }).click();
});

test('the map can be read with the keyboard', async ({ page }) => {
  await page.goto('/map?run=sim-dibs&t=137');
  const chart = page.locator('.board__chart svg');
  await chart.focus();
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowDown');
  const note = page.locator('.chart__note:not(.chart__note--denial)');
  await expect(note).toBeVisible();
  await expect(note).toContainText('lines');
  await page.keyboard.press('Escape');
  await expect(note).toHaveCount(0);
});

test('the map follows a coordinator when one answers', async ({ page }) => {
  await serveCoordinator(page);
  const problems = watch(page);
  await page.goto('/map');
  await expect(page.locator('main h1')).toHaveText('The map, live');
  // One claim comes from the map and one from the stream.
  await expect(page.locator('.board__chart .chart__seat.is-held')).toHaveCount(2);
  const note = page.locator('.chart__note--denial');
  await expect(note).toContainText('Already called');
  await expect(note).toContainText('agent-1');
  await expect(note).toContainText('gamma');
  const agents = page.locator('.agents__table tbody tr');
  await expect(agents.filter({ hasText: 'agent-1' })).toHaveCount(1);
  await expect(agents.filter({ hasText: 'agent-2' })).toHaveCount(1);
  await expect(page.locator('.stamp:not(.stamp--recorded)')).toHaveCount(0);
  await expect(page.getByLabel('Run', { exact: true })).toHaveValue('live');
  expect(problems).toEqual([]);
});

test('a visitor joins as an agent, calls dibs, and is told who holds a taken function', async ({ page }) => {
  await serveCoordinator(page);
  const sent: { method: string; path: string; body: unknown; auth: string | null }[] = [];
  // Registered after the coordinator, so these answer first.
  await page.route('**/v1/agents', async (route) => {
    sent.push({ method: route.request().method(), path: '/v1/agents', body: route.request().postDataJSON(), auth: null });
    await route.fulfill({ json: { agent: 'visitor-test-11', token: 'tok-1', color: 3 } });
  });
  await page.route('**/v1/claims', async (route) => {
    const body = route.request().postDataJSON() as { entities: string[] };
    sent.push({ method: route.request().method(), path: '/v1/claims', body, auth: await route.request().headerValue('authorization') });
    if (body.entities[0] === 'src/a.c#fn:alpha') {
      return route.fulfill({
        status: 409,
        json: { error: { code: 'claim_denied', message: 'held', holders: [{ entity: 'src/a.c#fn:alpha', agent: 'agent-1', intent: 'Tidy alpha' }], suggestions: ['src/b.c#fn:gamma'] } },
      });
    }
    return route.fulfill({ json: { granted: body.entities, lease_ms: 60000, headsup: [] } });
  });
  await page.goto('/map');
  const panel = page.locator('.tryit');
  await panel.getByLabel('Your agent name').fill('visitor-test-11');
  await panel.getByRole('button', { name: 'Join as an agent' }).click();
  await expect(panel.locator('.tryit__me')).toContainText('visitor-test-11');

  // The first choice is a free function, so the first call is granted.
  await panel.getByRole('button', { name: 'Call dibs' }).click();
  await expect(panel.locator('.tryit__ok')).toContainText('Dibs called on gamma');
  expect(sent.at(-1)).toMatchObject({ path: '/v1/claims', auth: 'Bearer tok-1', body: { entities: ['src/b.c#fn:gamma'] } });

  await panel.getByLabel('Function').selectOption('src/a.c#fn:alpha');
  await panel.getByRole('button', { name: 'Call dibs' }).click();
  await expect(panel.locator('.tryit__no')).toContainText('Already called by agent-1 (Tidy alpha)');
  await expect(panel.locator('.tryit__chip')).toHaveText('gamma');
  expect(sent.filter((request) => request.path === '/v1/agents')).toHaveLength(1);
});

test('a plain Git run is painted by editor and has no gate', async ({ page }) => {
  await page.goto('/map?run=sim-plain&t=150');
  await expect(page.getByRole('heading', { name: 'The merge' })).toBeVisible();
  await expect(page.locator('.board__chart .chart__overlap').first()).toBeVisible();
  await expect(page.locator('.board__chart .chart__tab')).toHaveCount(0);
  await expect(page.getByText('Plain Git prints no receipts.')).toBeVisible();
});

test('compare puts both arms on one clock with running totals', async ({ page }) => {
  await page.goto('/compare?t=215');
  await expect(page.getByRole('heading', { name: 'Plain Git' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'With dibs' })).toBeVisible();
  await expect(page.locator('.arm .chart__seat')).toHaveCount(300);
  const rows = page.locator('.score tbody tr');
  await expect(rows).toHaveCount(7);
  for (const label of ['Changes on the trunk', 'Merge conflicts', 'Landings sent back', 'Tokens spent', 'Dollars spent', 'Dollars wasted', 'Trunk']) {
    await expect(page.locator('.score').getByRole('rowheader', { name: label, exact: label === 'Trunk' })).toBeVisible();
  }
  // At 3:35 the plain run has finished and the Dibs run has not.
  await expect(page.locator('.arm').first()).toContainText('Finished at');
  await expect(page.locator('.arm').nth(1)).toContainText('Running.');
  await page.getByLabel('Position in the run').fill('0');
  await expect(rows.first().locator('td')).toHaveText(['0', '0']);
});

test('receipts are shown as tickets', async ({ page }) => {
  await page.goto('/receipts?run=sim-dibs');
  await expect(page.locator('.roll .ticket')).toHaveCount(32);
  // The bar is styled by a shared sheet. Opening this page first must still load it.
  await expect(page.locator('.receipts__bar')).toHaveCSS('display', 'flex');
  await expect(page.locator('.forge__ticket')).toContainText('No.');
  await expect(page.locator('.forge__ticket')).toContainText('simulated run');
});

test('the browser verifies the ledger and catches a forged receipt', async ({ page }) => {
  test.skip(!VERIFIER_BUILT, 'the WebAssembly verifier is not built (pnpm wasm)');
  await page.goto('/receipts?run=sim-dibs');
  await expect(page.locator('.ledger__checked')).toContainText('Every hash and every signature checks out');
  await expect(page.locator('.roll .ticket__verdict--verified')).toHaveCount(32);
  const verdict = page.locator('.forge__verdict');
  await expect(verdict).toContainText('Verifies.');

  await page.getByLabel('What it cost, in dollars').fill('0.01');
  await expect(verdict).toContainText('Does not verify.');
  await expect(verdict).toContainText('hash_mismatch');
  await expect(page.locator('.forge__ticket .ticket__verdict')).toHaveText('Does not verify');

  await page.getByRole('button', { name: 'Put it back' }).click();
  await expect(verdict).toContainText('Verifies.');

  await page.getByLabel('What it was for').fill('Something else entirely');
  await expect(verdict).toContainText('Does not verify.');
  await page.getByText('See exactly what is hashed').click();
  await expect(page.locator('.forge__canonical pre')).toContainText('"intent":"Something else entirely"');
  await expect(page.locator('.forge__canonical .is-different')).toBeVisible();
});

test('without the verifier the page says nothing was checked', async ({ page }) => {
  test.skip(VERIFIER_BUILT, 'the WebAssembly verifier is built, so this state cannot be reached');
  await page.goto('/receipts?run=sim-dibs');
  await expect(page.getByText('Verifier not loaded.')).toBeVisible();
  await expect(page.locator('.roll .ticket__verdict--unchecked')).toHaveCount(32);
  await expect(page.locator('.forge__verdict')).toContainText('Not checked.');
});

test('results show no chart, and no placeholder for one, until its file exists', async ({ page }) => {
  await page.goto('/results');
  await expect(page.getByRole('heading', { name: 'Measured so far' })).toBeVisible();
  await expect(page.locator('#collisions-title, #conflicts-title')).toHaveCount(0);
  await expect(page.getByText('This result has not been produced yet.')).toHaveCount(0);
  await expect(page.locator('.viz')).toHaveCount(0);
});

test('results list every codebase, the table opened in full', async ({ page }) => {
  await page.goto('/results');
  const section = page.locator('section[aria-labelledby="repos-title"]');
  await expect(section.getByRole('heading', { name: 'Every codebase' })).toBeVisible();
  await expect(section.getByRole('button', { name: 'Show the top 8' })).toBeVisible();
  // The eight-agent experiment has its own section, which the receipts page links to.
  // Three tables of four arms each: the third run's means, the second run's, then the first run's cells.
  await expect(page.locator('#collide .collide__table')).toHaveCount(3);
  await expect(page.locator('#collide .collide__table tbody tr')).toHaveCount(12);
  await expect(page.locator('#collide-run3-caption')).toContainText('Run 3');
  await expect(page.locator('#collide-run2-caption')).toContainText('Run 2');
  expect(await section.locator('.share__table tbody tr').count()).toBeGreaterThan(8);
});

test('results draw the collision curves and the conflict outcomes from their files', async ({ page }) => {
  await serveResultFixtures(page);
  await page.goto('/results');
  await expect(page.locator('.viz__line')).toHaveCount(3);
  await expect(page.locator('.viz__legend li')).toHaveText(['Same file', 'Same function', 'Same lines']);
  await expect(page.locator('.data-caption .stamp')).toHaveCount(2);
  await expect(page.locator('.bars tbody tr')).toHaveCount(4);

  // The same numbers as a table.
  await page.getByText('Show the numbers').click();
  await expect(page.locator('.viz__table tbody tr')).toHaveCount(8);

  // The arrow keys read values off the chart.
  await page.locator('.viz__plot svg').focus();
  await page.keyboard.press('ArrowRight');
  await expect(page.locator('.viz__tip')).toContainText('Same function');
});

/** Answers the measured-results index with the given files, whatever results/ held at build time. */
async function serveMeasured(page: Page, files: Record<string, unknown>): Promise<void> {
  await page.route('**/data/measured/**', async (route) => {
    const path = new URL(route.request().url()).pathname.replace(/^\/data\/measured\//, '');
    if (path === 'index.json') {
      const listed = Object.keys(files).map((name) => ({ path: name, bytes: 1, sha256: '0'.repeat(64), modified: '2026-12-10T00:00:00.000Z' }));
      return route.fulfill({ json: { synced_at: '2026-12-10T00:00:00.000Z', files: listed } });
    }
    return path in files ? route.fulfill({ json: files[path] }) : route.fulfill({ status: 404, body: '' });
  });
}

test('the model responds to its sliders and draws published points when it has them', async ({ page }) => {
  await serveMeasured(page, {});
  await page.goto('/model');
  await expect(page.getByText('No published points have been added yet.')).toBeVisible();
  const best = page.locator('.model__readout dd').first();
  const before = await best.innerText();
  await page.getByRole('slider', { name: 'Coupling' }).fill('0.02');
  await expect(best).not.toHaveText(before);
  await page.getByRole('slider', { name: 'Coupling' }).fill('0');
  await expect(best).toHaveText('more than 64 agents');

  await serveResultFixtures(page);
  await page.reload();
  await expect(page.locator('.viz__dot')).toHaveCount(7);
  await page.getByRole('button', { name: 'Fixture fit B' }).click();
  await expect(page.locator('.slider output').first()).toHaveText('22%');
});

test('the model draws a published curve from the fits file and sets the sliders to its fit', async ({ page }) => {
  const curve = (task: string, speedup: number[], sigma: number, kappa: number) => ({
    curve: `${task}/m`,
    task,
    model: 'Model M',
    agents: [1, 8, 16, 32],
    speedup,
    laws: { usl: { single: speedup[0], sigma, kappa, intervals: { kappa: { lo: 0, hi: 0.01, verdict: 'upper bound only', estimate: kappa } } } },
  });
  await serveMeasured(page, {
    'model/fits.json': {
      schema: 'dibs-model/frontier-fits/v1',
      note: 'Fixture fits.',
      provenance: { command: 'make fits', data: { source: { title: 'A fixture source', publisher: 'Nobody' } } },
      curves: [curve('alpha', [2, 8, 9, 9.5], 0.12, 0.0014), curve('beta', [1, 1.1, 1.2, 1.2], 0.8, 0)],
      held_out: { target: 32, train_sizes: [1, 8, 16], summary: { usl: { rmse_log: 0.2, median_abs_pct: 6, worst_abs_pct: 40 }, carry_forward: { rmse_log: 0.1, median_abs_pct: 4, worst_abs_pct: 60 } } },
    },
  });
  await page.goto('/model');
  await expect(page.getByText('2 curves, 2 tasks by 1 model,')).toBeVisible();
  await expect(page.locator('.heldout__verdict')).toContainText('No law beats repeating the 16-agent value');
  await page.getByLabel('Draw a published curve').selectOption('alpha/m');
  await expect(page.locator('.viz__dot')).toHaveCount(4);
  await expect(page.locator('.slider output').first()).toHaveText('12%');
  await expect(page.locator('.model__fitnote')).toContainText('upper bound only');
});

test('the theme switch changes the theme and remembers it', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'light' });
  await page.goto('/');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await page.getByRole('button', { name: 'Switch to the dark theme' }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
});

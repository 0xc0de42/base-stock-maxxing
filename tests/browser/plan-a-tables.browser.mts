/** Actual application browser evidence. FIXTURE_ROWS=1501 enables a separate controlled-provider run.
 * No wallet is connected and no transaction is requested. */
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { chromium, expect, type Page, type Route } from '@playwright/test';
import { installAssetLoadFixture } from '../helpers/asset-load-fixture.mts';
import { catalogToken } from '../helpers/catalog-snapshot.mts';
import { decodeAssetLoadRequestV2, decodeAssetLoadHttpResponseV2, none, some, type AssetLoadRequestV2 } from '@fusion/catalog-contracts';

const origin = process.env.FRONTEND_URL ?? 'http://localhost:13000';
const count = Number(process.env.FIXTURE_ROWS ?? 0);
const output = process.env.EVIDENCE_DIR ?? `test-results/plan-a/${count ? 'tables-fixture' : 'tables-live'}`;
await mkdir(output, { recursive: true });
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
page.setDefaultTimeout(30000);
const errors: string[] = [];
const telemetryErrors: string[] = [];
const findings: string[] = [];
const requests: unknown[] = [];
let browserRpcRequests = 0;
const checkpoints: unknown[] = [];
const responses: Promise<void>[] = [];
const start = Date.now();
page.on('pageerror', error => errors.push(error.message));
page.on('request', request => { if (new URL(request.url()).pathname.includes('/rpc')) browserRpcRequests++; if (new URL(request.url()).pathname === '/api/v1/load') requests.push({ elapsed: Date.now() - start, body: request.postDataJSON() as unknown }); });
page.on('response', response => {
  if (new URL(response.url()).pathname === '/api/v1/load') responses.push(response.body().then(bytes => {
    const decoded = decodeAssetLoadHttpResponseV2({ status: response.status(), body: JSON.parse(bytes.toString()) as unknown });
    const body = decoded.kind === 'ok' && decoded.value.status === 200 ? decoded.value.body : undefined;
    requests.push({ elapsed: Date.now() - start, status: response.status(), bytes: bytes.length,
      kind: body?.kind,
      destinations: body && 'destinations' in body ? Object.fromEntries(Object.entries(body.destinations).map(([name, entry]) => [name,
        entry.status === 'ready' ? { status: entry.status, pages: entry.snapshot.pages.map(page => ({ index: page.index, rows: page.rows.length })) } : { status: entry.status }])) : undefined,
      pages: body && 'snapshot' in body ? body.snapshot.pages.map(page => ({ index: page.index, rows: page.rows.length })) : undefined,
    });
  }).catch(error => { telemetryErrors.push(`Response observation failed: ${String(error)}`); }));
});
const rows = page.locator('tbody [data-row-key]');
const scroller = page.locator('div[aria-label]').filter({ has: page.locator('table') }).first();
async function capture(name: string) {
  await page.screenshot({ path: `${output}/${name}.png`, fullPage: !name.startsWith("h0-") });
  await page.screenshot({ path: `${output}/${name}-viewport.png` });
  await writeFile(`${output}/${name}.txt`, await page.locator('body').innerText());
  checkpoints.push({ name, elapsed: Date.now() - start, headings: await page.locator('th').allTextContents(),
    rows: await rows.count(), images: await page.locator('tbody img').evaluateAll(elements => elements.map(image => image instanceof HTMLImageElement ? { src: image.getAttribute('src'), complete: image.complete, width: image.naturalWidth } : {})) });
}
async function enterPicker(target: Page) {
  for (const button of await target.getByRole('button', { name: 'Launch a market', exact: true }).all()) {
    if (await button.isVisible()) { await button.click(); break; }
  }
  await target.locator('#fusion-create-name').fill('Browser evidence');
  await target.locator('#fusion-create-symbol').fill('EVID');
  await target.getByRole('button', { name: /^02 / }).click();
  await expect(rows.first()).toBeVisible({ timeout: 120000 });
}
async function leading() {
  return scroller.evaluate(element => {
    const top = element.getBoundingClientRect().top;
    const row = [...element.querySelectorAll<HTMLElement>('[data-row-key]')].find(row => row.getBoundingClientRect().bottom > top + 1);
    return row ? { key: row.dataset.rowKey, offset: row.getBoundingClientRect().top - top, scroll: element.scrollTop } : null;
  });
}
async function verifySelectedRetry(service: Awaited<ReturnType<typeof installAssetLoadFixture>>) {
  // Pick in reverse source order, then hide one choice with the local search.
  const rowKeys = () => rows.evaluateAll(elements => elements.map(row => row.getAttribute('data-row-key')?.toLowerCase()));
  const draft = (await rowKeys()).slice(0, 2).reverse();
  assert.equal(draft.length, 2);
  for (const address of draft) {
    assert(address);
    await page.locator(`tbody [data-row-key="${address}" i]`).click();
  }
  const reads: AssetLoadRequestV2[] = [];
  const interceptLookup = async (route: Route) => {
    const input = decodeAssetLoadRequestV2(route.request().postDataJSON() as unknown);
    if (input.kind === 'error' || input.value.kind === 'check') return route.fallback();
    reads.push(input.value);
    if (input.value.kind !== 'lookup') return route.fallback();
    const outage = { source: 'clanker', status: 'unavailable', reason: some('upstream-failure'),
      fetchedAtMs: none(), enumeration: 'unknown', refresh: 'idle' };
    if (reads.length === 1) return route.fulfill({ status: 503, json: { code: 'ASSETS_UNAVAILABLE', sources: [outage] } });
    const response = await service(input.value);
    assert(response.status === 200 && response.body.kind === 'lookup');
    const lookup = response.body;
    if (reads.length === 2) {
      // Only Stocks returns the visible choice. Its new symbol must be searchable while Clanker is down.
      const found = lookup.rows.find(row => row.identity.address.toLowerCase() === draft[1]);
      assert(found);
      return route.fulfill({ status: 200, json: { ...lookup,
        rows: [{ ...found, provenance: ['stocks'], metadata: { ...found.metadata, symbol: 'HYDRATED' } }],
        sources: lookup.sources.map(health => health.source === 'clanker' ? outage : health),
      } });
    }
    // Full resolution needs no retry even if another provider remains down.
    await route.fulfill({ status: 200, json: { ...lookup,
      sources: lookup.sources.map(health => health.source === 'stocks' ? { ...outage, source: 'stocks' } : health),
    } });
  };
  await page.route('**/api/v1/load', interceptLookup);
  await page.getByRole('button', { name: /^Selected/ }).click();
  const alert = page.getByRole('alert').filter({ hasText: 'Selected asset details' });
  const search = page.getByRole('textbox', { name: 'Search assets', exact: true });
  await expect(alert).toBeVisible();
  await expect(page.getByRole('button', { name: 'Refresh', exact: true })).toHaveCount(0);
  assert.deepEqual(await rowKeys(), draft);
  await capture('l2-selected-desktop');
  const [first] = reads;
  assert(first?.kind === 'lookup');
  assert.deepEqual(first.addresses, draft);
  const filter = first.addresses[1];
  await search.fill(filter);
  await expect(rows).toHaveCount(1);
  await page.waitForTimeout(500); // Beyond the source search debounce.
  assert.deepEqual(reads, [first], 'Selected search must stay local');
  await alert.getByRole('button', { name: 'Try again' }).click();
  await expect.poll(() => reads.length).toBe(2);
  await expect(alert).toContainText('Clanker · unavailable', { timeout: 30000 });
  await expect(search).toHaveValue(filter);
  await expect(rows).toContainText('HYDRATED');
  await search.fill('HYDRATED');
  await expect(rows).toHaveCount(1);
  assert.deepEqual(await rowKeys(), [filter]);
  await search.fill('');
  await expect(rows).toHaveCount(2);
  assert.deepEqual(await rowKeys(), draft);
  await capture('l2-selected-partial');
  await search.fill(filter);
  await expect(rows).toHaveCount(1);
  assert.deepEqual(reads, [first, first], 'Partial lookup keeps local search and waits for explicit retry');
  await alert.getByRole('button', { name: 'Try again' }).click();
  await expect.poll(() => reads.length).toBe(3);
  await expect(page.getByText('Updating selected asset details…')).toHaveCount(0, { timeout: 30000 });
  await expect(alert).toHaveCount(0);
  await expect(search).toHaveValue(filter);
  await expect(rows).toContainText('FIX');
  assert.deepEqual(await rowKeys(), [filter]);
  await search.fill('');
  await expect(rows).toHaveCount(2);
  assert.deepEqual(await rowKeys(), draft);
  await capture('l2-selected-retried');
  assert.deepEqual(reads, [first, first, first], 'Retries repeat only the original lookup, including the hidden choice');
  checkpoints.push({ selectedRetry: { draft, filter, reads } });
  await page.unroute('**/api/v1/load', interceptLookup);
}
try {
  const fixture = count ? await installAssetLoadFixture(page, origin, Array.from({ length: count }, (_, index) => ({
    ...catalogToken({ token: '0x' + (index + 10000).toString(16).padStart(40, '0'), symbol: `FIX${index + 1}`, name: `Controlled asset ${index + 1}` }),
    logoUrl: some('/demo-images/5371cf9ce0dcab8bb6e387cff8372c299135db9f64128731a11e69a3ec5867ba.jpg'),
  }))) : undefined;
  await page.goto(origin, { waitUntil: 'domcontentloaded' });
  await page.locator('[data-live-block]').first().waitFor({ timeout: 120000 });
  await page.locator('[data-row-key]').first().waitFor({ timeout: 120000 });
  const initialWindowScroll = await page.evaluate(() => window.scrollY);
  checkpoints.push({ h0ReadyMs: Date.now() - start, initialWindowScroll });
  if (initialWindowScroll > 1) findings.push('Fresh H0 load scrolled away from the page header');
  await capture('h0-desktop');
  const initialH0 = await page.locator('[data-row-key]').first().getAttribute('data-row-key');
  const h0Jump = await page.evaluate(() => { const target = document.documentElement.scrollHeight; window.scrollTo({ top: target, behavior: 'instant' }); return { target, initialY: window.scrollY, viewport: window.innerHeight }; });
  await page.waitForTimeout(500);
  const bottomH0 = await page.locator('[data-row-key]').first().getAttribute('data-row-key');
  checkpoints.push({ h0Bottom: { rendered: await page.locator('[data-row-key]').count(), first: bottomH0, initial: initialH0, jump: h0Jump, settledY: await page.evaluate(() => window.scrollY) } });
  if (bottomH0 === initialH0) findings.push('H0 bottom jump did not advance the rendered window');
  await capture('h0-bottom-desktop');
  await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
  await page.waitForTimeout(500);
  await page.setViewportSize({ width: 390, height: 844 });
  await capture('h0-mobile');
  await page.setViewportSize({ width: 1440, height: 1000 });
  await enterPicker(page);
  await capture('l2-all-desktop');
  const firstRowVisibility = await scroller.evaluate(element => {
    const row = element.querySelector('[data-row-key]');
    const header = element.querySelector('thead');
    return { rowTop: row?.getBoundingClientRect().top, headerBottom: header?.getBoundingClientRect().bottom, scrollTop: element.scrollTop };
  });
  checkpoints.push({ firstRowVisibility });
  if (firstRowVisibility.rowTop !== undefined && firstRowVisibility.headerBottom !== undefined && firstRowVisibility.rowTop < firstRowVisibility.headerBottom - 1)
    findings.push('Initial first row overlaps the sticky table header');
  assert.deepEqual((await page.locator('th').allTextContents()).map(value => value.trim()), ['#', 'Asset', 'Unit value', '24h', 'Volume 24h', 'Supply value']);
  await expect(page.getByRole('button', { name: 'Bankr', exact: true })).toHaveCount(0);
  for (const name of ['Trending', 'Clanker', 'Stocks', 'Fusion', 'All']) {
    const before = Date.now();
    await page.getByRole('button', { name, exact: true }).click();
    await page.waitForTimeout(500);
    checkpoints.push({ tab: name, observedAfterMs: Date.now() - before, rows: await rows.count() });
    await capture(`l2-${name.toLowerCase()}-desktop`);
  }
  if (count) {
    await page.getByRole('button', { name: 'Clanker', exact: true }).click();
    await expect(rows.first()).toContainText('FIX');
    await expect.poll(() => rows.first().locator('img').evaluate(image => image instanceof HTMLImageElement && image.naturalWidth > 0)).toBe(true);
    // Controlled variable heights exercise measurement, not visual-design fidelity.
    await page.addStyleTag({ content: 'html body tbody [data-row-key$="0"][data-row-key] td { padding-bottom: 43px; }' });
  }
  await scroller.evaluate(element => { element.scrollTop = 1800; });
  await page.waitForTimeout(1200);
  const before = await leading();
  await page.getByRole('button', { name: 'Stocks', exact: true }).click();
  await page.waitForTimeout(250);
  await page.getByRole('button', { name: count ? 'Clanker' : 'All', exact: true }).click();
  await page.waitForTimeout(1200);
  const after = await leading();
  checkpoints.push({ restoration: { before, after } });
  if (after?.key?.toLowerCase() !== before?.key?.toLowerCase()) findings.push('Tab switch did not restore leading identity');
  if (Math.abs((after?.offset ?? 0) - (before?.offset ?? 0)) > 3) findings.push('Tab switch did not restore pixel offset');
  if (fixture) await verifySelectedRetry(fixture);
  else {
    await page.locator('tbody [data-row-key]:not([aria-disabled=true])').first().click();
    await page.getByRole('button', { name: /^Selected/ }).click();
    await expect(rows).toHaveCount(1);
    await capture('l2-selected-desktop');
  }
  await page.getByRole('button', { name: count ? 'Clanker' : 'All', exact: true }).click();
  await page.setViewportSize({ width: 390, height: 844 });
  await capture('l2-mobile');
  await scroller.scrollIntoViewIfNeeded();
  await capture('l2-mobile-table');
  await scroller.evaluate(element => { element.scrollLeft = element.scrollWidth; });
  await capture('l2-mobile-metrics');
  await scroller.evaluate(element => { element.scrollLeft = 0; });
  await page.setViewportSize({ width: 1440, height: 1000 });
  if (count) {
    await scroller.evaluate(element => element.scrollIntoView({ block: 'center', behavior: 'instant' }));
    await page.waitForTimeout(250);
    if (process.env.SKIP_EVICTION !== "1") {
      // Exercise actual scroll jumps and eviction through the application's virtualized rows.
      for (let index = 0; index < 65; index++) {
        await scroller.evaluate(element => { element.scrollTop = element.scrollHeight; });
        await page.waitForTimeout(350);
      }
      await capture('eviction-forward');
      checkpoints.push({ forwardLeading: await leading(), text: await rows.last().innerText() });
      if (!/FIX1501\b/.test(await rows.last().innerText())) findings.push('Forward jumps did not reach final FIX1501 row');
      // Hold the first real prepend response so the viewport anchor can be measured before insertion.
      let prependObserved = false;
      let releasePrepend: () => void = () => {};
      const prependGate = new Promise<void>(resolve => { releasePrepend = resolve; });
      await page.route('**/api/v1/load', async route => {
        const input = decodeAssetLoadRequestV2(route.request().postDataJSON() as unknown);
        if (!prependObserved && input.kind === 'ok' && input.value.kind === 'continue') {
          prependObserved = true;
          await prependGate;
        }
        await route.fallback();
      });
      await scroller.evaluate(element => { element.scrollTop = 0; });
      let beforePrepend: Awaited<ReturnType<typeof leading>> = null;
      try {
        await expect.poll(() => prependObserved, { timeout: 15000 }).toBe(true);
        beforePrepend = await leading();
      } finally { releasePrepend(); }
      await expect.poll(async () => Number(await rows.first().locator('td').first().innerText()), { timeout: 15000 }).toBeLessThan(551);
      await page.waitForTimeout(250);
      const afterPrepend = await scroller.evaluate((element, key) => {
        const row = [...element.querySelectorAll<HTMLElement>('[data-row-key]')].find(row => row.dataset.rowKey?.toLowerCase() === key?.toLowerCase());
        return row ? { key: row.dataset.rowKey, offset: row.getBoundingClientRect().top - element.getBoundingClientRect().top, scroll: element.scrollTop } : null;
      }, beforePrepend?.key);
      checkpoints.push({ prependAnchor: { before: beforePrepend, after: afterPrepend } });
      if (beforePrepend?.key?.toLowerCase() !== afterPrepend?.key?.toLowerCase() || Math.abs((beforePrepend?.offset ?? 0) - (afterPrepend?.offset ?? 0)) > 3)
        findings.push('Prepending an evicted range moved the visible anchor');
      for (let index = 0; index < 30; index++) {
        await scroller.evaluate(element => { element.scrollTop = 0; });
        await page.waitForTimeout(350);
      }
      await capture('eviction-backward');
      checkpoints.push({ backwardLeading: await leading(), text: await rows.first().innerText() });
      if (!/FIX1\b/.test(await rows.first().innerText())) findings.push('Backward eviction did not restore the first fixture row');
    }
    let rejected = 0;
    let fail = true;
    await page.route('**/api/v1/load', async route => {
      const input = decodeAssetLoadRequestV2(route.request().postDataJSON() as unknown);
      if (!fail || input.kind === 'error' || input.value.kind !== 'continue') { await route.fallback(); return; }
      rejected++;
      await route.fulfill({ status: 503, json: { code: 'ASSETS_UNAVAILABLE', sources: input.value.query.filters.sources.map(source => ({
        source, status: 'unavailable', reason: some('upstream-failure'), fetchedAtMs: none(), enumeration: 'unknown', refresh: 'idle',
      })) } });
    });
    // A fresh matching query makes this failure test independent of backward-edge recovery.
    await page.getByRole('textbox', { name: 'Search assets', exact: true }).fill('Controlled');
    await expect(page.getByRole('button', { name: /^(Retry|Try again)$/ })).toBeVisible({ timeout: 30000 });
    const retained = await rows.count();
    assert(retained > 0, 'Continuation failure retains rows');
    const rejectedBefore = rejected;
    await page.waitForTimeout(1500);
    assert.equal(rejected, rejectedBefore, 'Retained error does not automatically retry');
    await capture('retained-error');
    fail = false;
    await page.getByRole('button', { name: /^(Retry|Try again)$/ }).click();
    await expect(page.getByRole('button', { name: /^(Retry|Try again)$/ })).toHaveCount(0);
    checkpoints.push({ retainedError: { retained, rejected } });
  }
  assert.deepEqual(findings, [], 'UI acceptance findings');
  assert.deepEqual(errors, [], 'No page errors');
  console.log(`PASS: ${count ? 'controlled fixture' : 'live'} tables; evidence ${output}`);
} catch (error) {
  checkpoints.push({ failure: error instanceof Error ? error.message : String(error) });
  await capture('failure');
  throw error;
} finally {
  await Promise.all(responses);
  const resourceSizes = await page.evaluate(() => performance.getEntriesByType('resource').filter(entry => new URL(entry.name).pathname === '/api/v1/load').map(entry => entry instanceof PerformanceResourceTiming ? { transferSize: entry.transferSize, encodedBodySize: entry.encodedBodySize, decodedBodySize: entry.decodedBodySize, durationMs: entry.duration } : {}));
  await writeFile(`${output}/observations.json`, JSON.stringify({ mode: count ? 'controlled-provider fixture' : 'real configured data', errors, telemetryErrors, findings, checkpoints, requests, resourceSizes, browserRpcRequests }, null, 2));
  await browser.close();
}

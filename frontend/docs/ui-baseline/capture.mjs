import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { chromium, expect } from '@playwright/test';

const origin = process.env.FRONTEND_URL ?? 'http://127.0.0.1:3018';
const output = new URL('./', import.meta.url);
const browser = await chromium.launch({ headless: true });
const columns = ['#', 'Token', 'Creator', 'Created', '1h', '4h', '12h', '24h', 'Volume (24h)', 'Liquidity', 'MCap'];
const fixtures = [
  ['KESTREL', 'Kestrel Lab'], ['HARBOR', 'Harbor Protocol'], ['FERN', 'Fern Network'],
  ['LUMEN', 'Lumen Collective'], ['RELAY', 'Relay Studio'], ['PIVOT', 'Pivot Labs'],
  ['ORCHID', 'Orchid Works'], ['CIRRUS', 'Cirrus Network'], ['HELIUM', 'Helium Stack'],
  ['BASTION', 'Bastion Lab'], ['NOVA', 'Nova Protocol'], ['SUNBEAM', 'Sunbeam Collective'],
];
const assets = fixtures.map(([symbol, name], index) => ({
  token: `0xabc${(1000 + index).toString(16).padStart(37, '0')}`,
  creator: `0xdef${(2000 + index).toString(16).padStart(37, '0')}`,
  symbol,
  name,
  createdAt: new Date(Date.UTC(2026, 11, 8 - index)).toISOString(),
  pair: `${symbol}/WETH`,
  priceUsd: 0.0038 / (index + 1),
  marketCapUsd: 940_000 - index * 52_000,
  volume24hUsd: 259_000 - index * 15_000,
  liquidityUsd: 81_000 - index * 5_300,
  changes: [0.7 - index, 3.2 - index, index - 4.5, 11.2 - index * 2.5],
}));

async function screenshot(page, name) {
  await page.evaluate(() => document.fonts.ready);
  await page.mouse.move(0, 0);
  await page.screenshot({ path: fileURLToPath(new URL(`${name}.png`, output)), animations: 'disabled' });
}

async function openVault(page) {
  await page.getByRole('button', { name: 'Launch a market', exact: true }).filter({ visible: true }).first().click();
  await page.getByRole('button', { name: '02 Vault', exact: true }).click();
  await expect(page.getByRole('heading', { name: /Vault assets/ })).toBeVisible();
}

try {
  for (const [device, viewport] of Object.entries({ desktop: { width: 1440, height: 1000 }, mobile: { width: 390, height: 844 } })) {
    const mobile = device === 'mobile';
    const page = await browser.newPage({ viewport, deviceScaleFactor: 1, hasTouch: mobile, isMobile: mobile, reducedMotion: 'reduce', locale: 'en-US', timezoneId: 'UTC' });
    page.setDefaultTimeout(15_000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => {
      if (/hydrat|server rendered HTML|didn.t match/i.test(message.text()) && ['error', 'warning'].includes(message.type())) errors.push(message.text());
    });
    await page.clock.setFixedTime(new Date('2026-12-09T12:00:00Z'));
    await page.route('**/api/assets?*', route => {
      const params = new URL(route.request().url()).searchParams;
      const query = (params.get('q') ?? '').toLowerCase();
      const feed = params.get('sortBy') === 'trending' ? [assets[1], assets[3], assets[0], assets[6], assets[2], assets[5]] : assets;
      const matches = feed.filter(asset => `${asset.symbol} ${asset.name} ${asset.token}`.toLowerCase().includes(query));
      const start = Number(params.get('cursor') ?? 0);
      const end = Math.min(matches.length, start + Number(params.get('limit') ?? 20));
      return route.fulfill({ json: { assets: matches.slice(start, end), nextCursor: end < matches.length ? String(end) : null, incomplete: false } });
    });

    await page.goto(origin);
    const home = page.locator('#markets');
    await expect(page.getByRole('heading', { name: 'Combine assets. Create markets.' })).toBeVisible();
    await expect(home.getByText('HARBOR', { exact: true })).toBeVisible();
    await expect(home.locator('table')).toHaveCount(0);
    await expect(home.locator('[data-fusion-qb]').first()).toBeDisabled();
    await screenshot(page, `h0-${device}`);
    await home.evaluate(element => element.scrollIntoView({ block: 'start' }));
    await screenshot(page, `h0-${device}-markets`);

    const firstStar = home.locator('[data-fusion-star]').first();
    await firstStar.click();
    await expect(page.getByRole('button', { name: 'Disconnect demo wallet' })).toBeVisible();
    await expect(firstStar).toHaveAttribute('aria-pressed', 'false');
    await firstStar.click();
    await expect(firstStar).toHaveAttribute('aria-pressed', 'true');
    await home.getByRole('button', { name: /Favorites/ }).click();
    await expect(home.locator('[data-fusion-star]')).toHaveCount(1);

    await openVault(page);
    const vault = page.locator('#launch-assets');
    const tabs = vault.getByRole('group', { name: 'Vault assets' }).getByRole('button');
    const rows = vault.locator('tbody tr');
    await expect(tabs).toHaveText(['All', /Selected\s*0/, 'Clanckr', 'Trending']);
    await expect(vault.getByRole('columnheader')).toHaveText(columns);
    await expect(rows).toHaveCount(assets.length);
    await page.evaluate(() => window.scrollTo(0, 0));
    if (mobile) await vault.evaluate(element => element.scrollIntoView({ block: 'start' }));
    await screenshot(page, `l2-${device}`);
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), `${device}: viewport fits`);

    const marketCap = vault.getByRole('button', { name: 'MCap', exact: true });
    const marketCapHeader = vault.getByRole('columnheader', { name: 'MCap', exact: true });
    for (const direction of ['descending', 'ascending', 'none']) {
      await marketCap.click();
      await expect(marketCapHeader).toHaveAttribute('aria-sort', direction);
      await expect(rows.first().getByText(direction === 'ascending' ? 'SUNBEAM' : 'KESTREL', { exact: true })).toBeVisible();
    }

    await vault.getByRole('button', { name: 'Clanckr', exact: true }).click();
    await expect(rows).toHaveCount(assets.length);
    const kestrel = rows.filter({ hasText: 'Kestrel Lab' });
    await kestrel.locator('td').nth(1).click();
    await expect(kestrel).toHaveAttribute('aria-selected', 'true');
    const weight = page.locator('#launch-weights').getByRole('slider', { name: 'KESTREL', exact: true });
    await weight.fill('2000');
    await expect(weight).toHaveValue('2000');
    await vault.getByRole('button', { name: 'Trending', exact: true }).click();
    await expect(rows).toHaveCount(6);
    await expect(kestrel).toHaveAttribute('aria-selected', 'true');
    await expect(weight).toHaveValue('2000');
    // Selected uses recent metadata in the original UI. Search for a recent asset
    // before entering the Selected tab to exercise persistence in both modes.
    await vault.getByRole('button', { name: 'Clanckr', exact: true }).click();
    await vault.getByRole('textbox', { name: 'Search assets' }).fill('fern');
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText('Fern Network');
    await tabs.filter({ hasText: 'Selected' }).click();
    await expect(kestrel).toHaveAttribute('aria-selected', 'true');
    await expect(weight).toHaveValue('2000');
    await expect(vault.getByText(/Selection saves a portfolio draft/)).toBeVisible();

    await page.reload();
    await openVault(page);
    await expect(kestrel).toHaveAttribute('aria-selected', 'true');
    await expect(weight).toHaveValue('2000');
    assert.deepEqual(errors, []);
    await page.close();
    console.log(`PASS ${device}: H0, favorites, L2 tabs and columns, sorting, search, selection and weight after reload`);
  }
} finally {
  await browser.close();
}

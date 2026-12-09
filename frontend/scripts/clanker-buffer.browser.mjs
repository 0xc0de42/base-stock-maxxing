import assert from 'node:assert/strict';
import { chromium, expect } from '@playwright/test';
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const requests = [];
  let releaseTrending;
  const trendingGate = new Promise(resolve => { releaseTrending = resolve; });
  await page.route('**/api/assets?*', async route => {
    const url = new URL(route.request().url());
    const trending = url.searchParams.get('sortBy') === 'trending';
    const offset = Number(url.searchParams.get('cursor') || 0), limit = Number(url.searchParams.get('limit') || 20);
    const total = trending ? 38 : 350;
    const end = Math.min(offset + limit, total);
    requests.push({ trending, offset, limit });
    if (trending) await trendingGate;
    await route.fulfill({ json: {
      assets: Array.from({ length: end - offset }, (_, i) => ({ token: `0x${(offset + i + (trending ? 1000 : 1)).toString(16).padStart(40, '0')}`, symbol: `${trending ? 'TREND' : 'RECENT'}${offset + i}`, name: 'Buffer test' })),
      nextCursor: end < total ? String(end) : null,
    } });
  });
  await page.goto(process.env.FRONTEND_URL ?? 'http://localhost:3000');
  await expect.poll(() => requests.filter(r => !r.trending).reduce((sum, r) => sum + r.limit, 0)).toBe(150);
  await expect(page.getByRole('status')).toHaveText('Loading All, Clanckr, and Trending assets…');
  await expect(page.getByRole('button', { name: 'Launch a market', exact: true })).toHaveCount(0);
  releaseTrending();
  const home = page.locator('#markets');
  await expect(home.getByText('TREND0', { exact: true })).toBeVisible();
  assert.equal(await home.locator('table').count(), 0, 'Original H0 list layout is retained');
  await expect(home.locator('[data-fusion-qb]').first()).toBeDisabled();
  assert.equal(await home.locator('[data-fusion-star]').count(), 38, 'Main list is populated by Clanker, not mock portfolios');
  await page.getByRole('button', { name: 'Launch a market', exact: true }).first().click();
  await page.getByRole('button', { name: '02 Vault', exact: true }).click();
  await expect(page.locator('tbody tr')).toHaveCount(150);
  await page.getByRole('button', { name: 'Clanckr', exact: true }).click();
  await expect(page.locator('tbody tr')).toHaveCount(150);
  const first = page.locator('tbody tr').filter({ hasText: 'RECENT0' });
  await first.click();
  await page.locator('tbody tr').nth(50).scrollIntoViewIfNeeded();
  await expect(page.locator('tbody tr')).toHaveCount(200);
  await page.locator('tbody tr').nth(100).scrollIntoViewIfNeeded();
  await expect(page.locator('tbody tr')).toHaveCount(250);
  await page.getByRole('button', { name: 'Trending', exact: true }).click();
  await expect(page.locator('tbody tr')).toHaveCount(38);
  await expect(page.getByText('All 38 matching trending tokens loaded. Clanker has no next page.')).toBeVisible();
  await page.getByRole('button', { name: /Selected/ }).first().click();
  await expect(page.locator('tbody tr')).toHaveCount(1);
  assert.equal(await first.getAttribute('aria-selected'), 'true');
  assert(requests.every(r => r.limit <= 20), 'Upstream API page limit respected');
  console.log('Recent/trending tabs, 150-row preload, 50-row increments, 100-row buffer, and cross-tab selection passed.');
} finally { await browser.close(); }

import assert from 'node:assert/strict';
import { chromium } from '@playwright/test';

const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const token = (suffix, symbol) => ({ token: `0x${suffix.padStart(40, '0')}`, symbol, name: symbol, priceUsd: null, marketCapUsd: null });
  await page.route('**/api/assets?*', route => {
    const url = new URL(route.request().url());
    if (url.searchParams.get('q') === 'offline') return route.fulfill({ status: 502, json: { error: 'Unavailable' } });
    const second = url.searchParams.get('cursor') || url.searchParams.get('q');
    return route.fulfill({ json: { assets: second ? [token('21', 'SECOND')] : Array.from({length:20}, (_, i) => token(String(i + 1), i === 0 ? 'FIRST' : `TOKEN${i}`)), nextCursor: second ? null : 'page2', incomplete: false } });
  });
  await page.goto(process.env.FRONTEND_URL ?? 'http://localhost:3000');
  await page.getByRole('button', { name: 'Launch a market', exact: true }).first().click();
  await page.getByRole('button', { name: '02 Vault', exact: true }).click();
  const first = page.locator('tbody tr').filter({ hasText: 'FIRST' });
  await first.click();
  assert.equal(await first.getAttribute('aria-selected'), 'true');
  await page.getByLabel('recent Clanker assets', { exact: true }).evaluate(element => { element.scrollTop = element.scrollHeight; });
  await page.locator('tbody tr').filter({ hasText: 'SECOND' }).waitFor();
  assert.equal(await first.getAttribute('aria-selected'), 'true');
  const search = page.locator('#launch-assets input').first();
  await search.fill('SECOND');
  await page.locator('tbody tr').filter({ hasText: 'SECOND' }).waitFor();
  await page.getByRole('button', { name: /Selected/ }).first().click();
  await first.waitFor();
  assert.equal(await first.getAttribute('aria-selected'), 'true');
  await search.fill('offline');
  await page.getByRole('alert').filter({ hasText: 'could not be loaded' }).waitFor();
  assert.deepEqual(errors, []);
  console.log('Clanker picker: selection, pagination, search persistence, and API failure passed.');
} finally { await browser.close(); }

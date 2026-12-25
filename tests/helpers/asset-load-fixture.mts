import type { Page } from '@playwright/test';
import { assetDestinationQuery, decodeAssetLoadHttpResponseV2, err, none, ok, some, type CatalogRow, type AssetSource } from '@fusion/catalog-contracts';
import { createAssetLoadServiceV2 } from '../../backend/src/assets/loadV2.js';
import type { AssetCollection, CollectionRead } from '../../backend/src/assets/collection.js';
import { normalizeCatalog } from '../../backend/src/assets/normalize.js';
import { silentLogger } from './log.mts';

/** Controlled external-provider rows through the production v2 service. Fusion rows and execution
 * context still come from the running backend; browser routes never intercept this Node-side fetch.
 * This is fixture evidence, not validation of real external-provider discovery. */
function unavailable(sources: AssetSource[]) {
  return err({ code: 'ASSETS_UNAVAILABLE' as const, sources: sources.map(source => ({ source, status: 'unavailable' as const,
    reason: some('upstream-failure' as const), fetchedAtMs: none<number>(), enumeration: 'unknown' as const, refresh: 'idle' as const })) });
}

export async function installAssetLoadFixture(page: Page, origin: string, external: readonly CatalogRow[],
  launchHints: AssetCollection['launchHints'] = []) {
  const read: CollectionRead = async ({ scope, sources: requested = ['fusion', 'clanker', 'stocks'] }) => {
    const query = assetDestinationQuery(scope, 'fusion');
    try {
      const response = await fetch(new URL('/api/v1/load', origin), {
        method: 'POST', signal: AbortSignal.timeout(45000), headers: { 'content-type': 'application/json' }, body: JSON.stringify({ version: 2, kind: 'query', query }),
      });
      const decoded = decodeAssetLoadHttpResponseV2({ status: response.status, body: await response.json() });
      if (decoded.kind === 'error' || decoded.value.status !== 200 || !('snapshot' in decoded.value.body)) return unavailable(requested);
      let snapshot = decoded.value.body.snapshot;
      const fusion = snapshot.pages.flatMap(page => page.rows);
      while (snapshot.nextCursor.kind === 'some') {
        const next = await fetch(new URL('/api/v1/load', origin), { method: 'POST', signal: AbortSignal.timeout(45000), headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ version: 2, kind: 'continue', query, snapshotId: snapshot.snapshotId, cursor: snapshot.nextCursor.value, count: 3 }) });
        const result = decodeAssetLoadHttpResponseV2({ status: next.status, body: await next.json() });
        if (result.kind === 'error' || result.value.status !== 200 || !('snapshot' in result.value.body)) return unavailable(requested);
        snapshot = result.value.body.snapshot;
        fusion.push(...snapshot.pages.flatMap(page => page.rows));
      }
      const now = Date.now();
      const rows = [ ...(requested.includes('fusion') ? fusion : []),
        ...external.filter(row => row.provenance.some(source => requested.includes(source)))
          .map(row => normalizeCatalog(row, scope.deploymentId, snapshot.execution, now)) ];
      return ok({ rows, launchHints, execution: snapshot.execution, dataRevision: `fixture-${snapshot.dataRevision}`, createdAtMs: now,
        clankerRanking: external.filter(row => row.provenance.includes('clanker')).map(row => row.identity.address),
        sources: requested.map(source => source === 'fusion' ? snapshot.sources[0] : {
          source, status: 'healthy' as const, reason: none(), fetchedAtMs: some(now), enumeration: 'complete' as const, refresh: 'idle' as const,
        }),
      });
    } catch (cause) {
      console.error('Asset fixture upstream failed:', cause instanceof Error ? cause.message : String(cause));
      return unavailable(requested);
    }
  };
  const service = createAssetLoadServiceV2(read, { logger: silentLogger });
  await page.route('**/api/v1/load', async route => {
    const input: unknown = route.request().postDataJSON();
    const response = await service(input);
    await route.fulfill({ status: response.status, json: response.body });
  });
  return service;
}

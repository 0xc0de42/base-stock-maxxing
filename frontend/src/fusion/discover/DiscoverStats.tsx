"use client";
import { backing, toNum } from "../core";
import { totalBacking } from "../live/h0";
import type { Ctx } from "../shell/context";
import { Amount } from "../ui/Amount";
import { VaultTotals } from "./VaultTotals";

/** Section 01 from the browser's own chain snapshot (the preview and the rollback path). */
export function DiscoverStats({ ctx }: { ctx: Ctx }) {
  const { ui, snap } = ctx;
  const rows = snap.indexes.map((index) => ({ index, total: backing(snap, index).total }));
  const sum = rows.reduce((total, row) => total + row.total, 0);
  const volumes = snap.indexes.flatMap((index) => (index.volume === undefined ? [] : [toNum(index.volume)]));
  return (
    <VaultTotals
      ui={ui}
      total={snap.live ? <Amount raw={totalBacking(snap.live)} token={snap.live.quote} /> : ui.f.usd(sum)}
      markets={ui.f.int(snap.live?.markets.length ?? rows.length)}
      volume={volumes.length ? ui.f.usd(volumes.reduce((total, value) => total + value, 0)) : undefined}
      shares={
        sum > 0
          ? rows
              .sort((a, z) => z.total - a.total)
              .map(({ index, total }) => ({ token: index.token, symbol: index.symbol, share: total / sum }))
          : []
      }
      onOpen={ctx.open}
    />
  );
}

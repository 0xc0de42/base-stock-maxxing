export const bpsText = (bps: number) =>
  (bps / 100)
    .toFixed(2)
    .replace(/\.00$/, "")
    .replace(/(\.\d)0$/, "$1");

/** Move `amount` bps into (positive) or out of (negative) the free rows, in proportion to what they hold; equal split when they hold nothing. */
export function spreadBps(
  values: number[],
  amount: number,
  skip: ReadonlySet<number>,
): number[] {
  const free = values.map((_, i) => i).filter((i) => !skip.has(i));
  if (!free.length || amount === 0) return values;
  const base = free.reduce((sum, i) => sum + values[i], 0);
  if (amount < 0 && base === 0) return values;
  const raw = free.map((i) =>
    base > 0 ? (amount * values[i]) / base : amount / free.length,
  );
  const whole = raw.map((r) => Math.trunc(r));
  let rest = amount - whole.reduce((sum, x) => sum + x, 0);
  const order = raw
    .map((r, k) => ({ k, frac: Math.abs(r - Math.trunc(r)) }))
    .sort((x, y) => y.frac - x.frac || x.k - y.k);
  for (let j = 0; rest !== 0 && j < order.length * 4; j++) {
    const k = order[j % order.length].k;
    const step = Math.sign(rest);
    if (values[free[k]] + whole[k] + step < 0) continue;
    whole[k] += step;
    rest -= step;
  }
  const next = [...values];
  free.forEach((i, k) => {
    next[i] = Math.max(0, values[i] + whole[k]);
  });
  return next;
}

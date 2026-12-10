'use strict';
function integer(value, name, min, max) {
  if (!/^\d+$/.test(String(value)) || !Number.isSafeInteger(Number(value)) || Number(value) < min || Number(value) > max)
    throw new Error(`${name} must be an integer from ${min} to ${max}.`);
  return Number(value);
}
function scenario(env = process.env) {
  const history = integer(env.DEMO_HISTORY ?? '96', 'DEMO_HISTORY', 2, 1000);
  const continuous = env.DEMO_LIVE_COUNT === 'continuous';
  const live = integer(continuous ? env.DEMO_LIVE_BUDGET ?? '100' : env.DEMO_LIVE_COUNT ?? '0',
    continuous ? 'DEMO_LIVE_BUDGET' : 'DEMO_LIVE_COUNT', 0, 1000000);
  // 10 USDC creation budget per slot, and the existing deterministic 1–5 USDC deposit.
  const slots = history + live;
  const traderUsdc = Math.floor(slots / 5) * 15 + (slots % 5) * (slots % 5 + 1) / 2;
  return { history, live, continuous, creatorUsdc: slots * 10, traderUsdc };
}
module.exports = { integer, scenario };

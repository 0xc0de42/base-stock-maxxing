import { forkCase } from "./fixture.mts";
import { buyRow, wizardLaunch } from "./mixed.mts";
await forkCase(
  "MX1",
  "Launch a mixed V3/V4 Clanker basket and Quick Buy the new row as a second wallet.",
  "Confirmed factory and both custody balances match the review. The persistent row receives exactly one buyer fill.",
  async (qa) => {
    const { token } = await wizardLaunch(qa, "MX1");
    await buyRow(qa, qa.manifest, token);
  },
);

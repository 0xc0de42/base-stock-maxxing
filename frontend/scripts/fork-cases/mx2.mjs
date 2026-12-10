import { forkCase } from "./fixture.mjs";
import { buyRow, opposite, registeredMarket, wizardLaunch } from "./mixed.mjs";
await forkCase(
  "MX2",
  "Switch venue in a mixed draft, create the portfolio and buy the earlier venue’s market.",
  "The reviewed basket survives switching, the new factory registers it and the first market’s owner receives its buy.",
  async (qa) => {
    const previous = opposite(qa);
    const { token } = await registeredMarket(qa, previous);
    await wizardLaunch(qa, "MX2", true);
    await buyRow(qa, previous, token, qa.manifest.venue);
  },
);

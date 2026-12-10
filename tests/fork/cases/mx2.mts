import { present } from "../../../scripts/lib/values.cts";
import { forkCase } from "./fixture.mts";
import { buyRow, opposite, registeredMarket, wizardLaunch } from "./mixed.mts";
await forkCase(
  "MX2",
  "Switch venue in a mixed draft, create the portfolio and buy the earlier venue’s market.",
  "The reviewed basket survives switching, the new factory registers it and the first market’s owner receives its buy.",
  async (qa) => {
    const previous = opposite(qa);
    const { token } = await registeredMarket(qa, present(previous));
    await wizardLaunch(qa, "MX2", true);
    await buyRow(qa, present(previous), token, qa.manifest.venue);
  },
);

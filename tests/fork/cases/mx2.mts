import { forkCase } from "./fixture.mts";
import { buyRow, registeredMarket, wizardLaunch } from "./mixed.mts";
await forkCase(
  "MX2",
  "Launch a mixed basket and buy a previously registered portfolio.",
  "The factory registers the new basket and the earlier market remains tradable.",
  async (qa) => {
    const { token } = await registeredMarket(qa, qa.manifest);
    await wizardLaunch(qa, "MX2");
    await buyRow(qa, qa.manifest, token);
  },
);

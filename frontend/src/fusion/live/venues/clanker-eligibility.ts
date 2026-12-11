import { assessClankerConstituent as assess } from "../../../../../packages/fusion-read/src/clanker-eligibility";
import { legacyLaunchHint, forgetClankerLaunchHint } from "./clanker-launch-hints";
export type { ConstituentEligibility } from "../../../../../packages/fusion-read/src/clanker-eligibility";
export function assessClankerConstituent(provider: Parameters<typeof assess>[0], manifest: Parameters<typeof assess>[1], token: Parameters<typeof assess>[2], block: Parameters<typeof assess>[3], route?: Parameters<typeof assess>[4]) {
  return assess(provider, manifest, token, block, route, { lookup: legacyLaunchHint, forget: forgetClankerLaunchHint });
}

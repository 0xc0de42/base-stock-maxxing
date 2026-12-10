import { forkCase } from "./fixture.mts";
import { runHolderClaim } from "./holder-claim.mts";

await forkCase(
  "R2",
  "Claim the eligible wallet’s positive holder reward from market detail.",
  "The receipt pays the wallet exactly its tracker entitlement. Its refreshed claimable amount is zero onchain and in market detail.",
  runHolderClaim,
);

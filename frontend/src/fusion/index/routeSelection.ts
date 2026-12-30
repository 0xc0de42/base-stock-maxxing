import type { AssetRow } from "@fusion/catalog-contracts";
import { ANVIL_CHAIN_ID, BASE_CHAIN_ID } from "../../config/constants";
import {
  checkIndexBasketEligibility,
  confirmedBlock,
  type Eligibility,
  type EligibilityRequest,
} from "./basketEligibility";
import { registerVaultRoute, retryReasons, unavailableReasons } from "./routeCheck";

/** A one-shot command for the picker event. Restoring a draft or rechecking a block only runs eligibility. */
export async function selectBasketAsset(
  input: EligibilityRequest,
  row: Pick<AssetRow, "identity" | "execution" | "classification" | "provenance">,
): Promise<Eligibility> {
  const checked = await checkIndexBasketEligibility(input);
  if (checked.status !== "registration_required" || input.signal.aborted) return checked;
  const {
    client: { manifest },
    token,
    signal,
  } = input;
  if (
    manifest.executionVersion !== 5 ||
    manifest.routePolicyVersion !== 1 ||
    manifest.chainId !== ANVIL_CHAIN_ID ||
    row.execution.kind !== "fork" ||
    row.execution.chainId !== manifest.chainId ||
    row.identity.chainId !== BASE_CHAIN_ID ||
    row.identity.address.toLowerCase() !== token.toLowerCase() ||
    row.classification !== "token" ||
    row.provenance.length !== 1 ||
    row.provenance[0] !== "clanker"
  )
    return { status: "unavailable", reason: unavailableReasons.REGISTRATION_DISABLED };

  const status = await registerVaultRoute(
    { chainId: manifest.chainId, factory: manifest.contracts.factory, executor: manifest.contracts.executor, token },
    signal,
  );
  switch (status.status) {
    case "ready": {
      // Only a fresh canonical read and funded simulation can enable review.
      const confirmation = await confirmedBlock(input.client, input.block, status);
      if (confirmation.kind === "error") return confirmation.error;
      if (signal.aborted) return { status: "error", reason: retryReasons.BLOCK_REPLACED };
      return checkIndexBasketEligibility({ ...input, block: confirmation.value });
    }
    case "registration_required":
      return status;
    case "retry":
      return { status: "error", reason: retryReasons[status.reason] };
    case "unavailable":
      return { status: "unavailable", reason: unavailableReasons[status.reason] };
  }
}

import { ponder } from "ponder:registry";
import { source } from "ponder:schema";
import { settings } from "../ponder.config.js";

ponder.on("Local:block", async ({ event, context }) => {
  if (event.block.number !== BigInt(settings.startBlock)) return;
  if (event.block.hash !== settings.anchorHash) {
    // A changed deployment anchor invalidates the entire generation. Ponder
    // must abort the indexing transaction instead of moving past this block.
    throw new Error("FACTORY_ANCHOR_MISMATCH");
  }

  await context.db.insert(source).values({
    scopeId: settings.scopeId,
    generationId: settings.generationId,
    streamId: "local",
    sourceId: settings.factory,
    family: "clanker-vault",
    version: 5,
    emitter: settings.factory,
    originChain: context.chain.id,
    rpcChain: context.chain.id,
    deploymentBlock: event.block.number,
    startBlock: event.block.number,
    endBlock: settings.endBlock.kind === "some" ? BigInt(settings.endBlock.value) : null,
    anchorHash: event.block.hash,
    abiRevision: "clanker-vault-v5",
  });
});

"use strict";

import { Contract, ZeroAddress } from "ethers";
import { connectFork, fail } from "./base-fork.cts";
import { BASE, readNativePolicy } from "./deployment-policy.cts";
const native = require("./abi/bankr-native.json");

// Exercise ordinary launchpad registration with the operator's local Anvil funds.
// connectFork checks loopback, Anvil, chain 31337 and the pinned Base block hash.
async function registerForkPad() {
  const provider = await connectFork();
  try {
    const operator = await provider.getSigner(6);
    const registry = new Contract(
      BASE.bankr.registry,
      [
        ...native.registry,
        "function register(address,address[],uint256[],string) payable returns(uint64)",
      ],
      operator,
    );
    const args = [
      ZeroAddress,
      [],
      [],
      "",
      { value: await registry.registrationBondWei() },
    ];
    const id = await registry.register.staticCall(...args);
    const registration = await (await registry.register(...args)).wait();
    const pad = await registry.getLaunchpad(id);
    if (
      registration.status !== 1 ||
      pad.operator !== operator.address ||
      pad.signer !== ZeroAddress
    ) {
      throw new Error(
        "Fork registration did not establish the expected open pad.",
      );
    }
    const settings = new Contract(
      BASE.bankr.settings,
      ["function setKnobs(uint64,uint8[],(uint64,uint64,uint64)[])"],
      operator,
    );
    // SDK 1.0.0 settings IDs for decaySecs, vestBps, vestedTotalBps, capSecs.
    const configuration = await (
      await settings.setKnobs(
        id,
        [2, 7, 9, 15],
        [
          [0, 120, 0],
          [0, 9999, 0],
          [0, 9999, 0],
          [0, 600, 0],
        ],
      )
    ).wait();
    const policy = await readNativePolicy(
      provider,
      "bankr",
      BASE.usdc,
      10n ** 27n,
      id,
      6,
      configuration.blockNumber,
    );
    if (policy.blockers.length || policy.warnings.length)
      throw new Error(JSON.stringify([...policy.blockers, ...policy.warnings]));
    console.log(
      JSON.stringify({
        launchpadId: String(id),
        operator: operator.address,
        registration: registration.hash,
        configuration: configuration.hash,
        blockNumber: configuration.blockNumber,
        blockHash: configuration.blockHash,
      }),
    );
  } finally {
    provider.destroy();
  }
}
registerForkPad().catch(fail);

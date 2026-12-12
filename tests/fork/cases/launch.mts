import type { CreateForm } from "../../../frontend/src/fusion/core.ts";
import type { LaunchFunding } from "../../../frontend/src/fusion/live/originalLaunch.ts";
import { present } from "../../../scripts/lib/values.cts";
import { recordValue, stringValue } from "../../helpers/assert-values.cts";
import { poolPurchase } from "./pool-purchase.mts";
import assert from "node:assert/strict";
import { Contract, getAddress, toQuantity } from "ethers";
import { ForkContext } from "./fixture.mts";

// Override form/funding fields for a case while keeping the native planner,
// exact approvals, funded re-simulation and receipt checks shared with the UI.
export async function launchFixture(
  qa: Pick<
    ForkContext,
    "lib" | "rpc" | "manifest" | "deployments" | "result" | "signer" | "backend"
  >,
  {
    form = {},
    funding = {},
    account = 2,
  }: {
    form?: Partial<CreateForm>;
    funding?: Partial<LaunchFunding>;
    account?: number;
  } = {},
) {
  const defaults = qa.lib.demoPortfolio(
    0,
    2,
    "ipfs://local-integration-fixture/{symbol}",
  );
  const fields = {
    ...defaults.form,
    ...form,
  };
  const terms = {
    ...defaults.funding,
    ...funding,
  };
  const creator = getAddress((await qa.signer(account)).address);
  const backend = qa.backend(account);
  let review = await qa.lib.prepareOriginalLaunch(
    backend,
    creator,
    fields,
    terms,
  );
  const progress = (event: unknown) => {
    if (recordValue(event).hash) qa.result.transactions.push(event);
  };
  if (review.plan.simulation === "needs-approval")
    review = await qa.lib.reprepareApprovedLaunch(backend, review, progress);
  if (
    review.plan.blockers.some(
      (b: { code: string }) => b.code === "SIMULATION_FAILED",
    )
  ) {
    const { to, data, value } = review.plan.transaction;
    const failure = await qa.rpc
      .send("eth_call", [
        { from: creator, to, data, value: toQuantity(value) },
        toQuantity(review.plan.binding.block.number),
      ])
      .then(
        () => undefined,
        (error) =>
          error.info?.error?.message ??
          error.error?.message ??
          error.shortMessage,
      );
    qa.result.simulationFailure = {
      blockers: review.plan.blockers,
      rpcMessage: failure,
    };
  }
  assert.equal(
    review.plan.simulation,
    "passed",
    JSON.stringify(qa.result.simulationFailure ?? review.plan.blockers),
  );
  const launch = await backend.executeLaunch(review.plan, progress);
  assert(launch.createdToken && launch.createdVault);
  const confirmedLaunch = {
    ...launch,
    createdToken: launch.createdToken,
    createdVault: launch.createdVault,
  };
  await qa.lib.verifyOriginalLaunch(backend, review.plan, launch);
  return { launch: confirmedLaunch, review, creator, backend };
}

export async function launchRewardFixture(qa: ForkContext) {
  const { launch } = await launchFixture(qa, {
    form: {
      name: "QA Revenue Basket",
      symbol: "QAREV",
      dividends: "50",
      acc: "15",
      ret: "10",
      minHold: "0.001",
      minStrategy: "0.000001",
    },
  });
  const holder = getAddress((await qa.signer(3)).address);
  const fills = [];
  const amountIn = 1000000n;
  for (let i = 0; i < 2; i++) {
    fills.push(
      await poolPurchase(
        qa.backend(3),
        {
          account: holder,
          token: launch.createdToken,
          amountIn,
          slippageBps: 100,
        },
        (event: unknown) => {
          if (recordValue(event).hash) qa.result.transactions.push(event);
        },
      ),
    );
  }
  return {
    token: launch.createdToken,
    vault: launch.createdVault,
    holder,
    fills,
  };
}

// A owns a routed basket, and B holds A shares. Creator #2 already receives A
// shares at launch so B can fund its reviewed quantity in kind without a swap.
export async function launchNestedFixture(qa: ForkContext) {
  const child = await launchFixture(qa, {
    form: {
      name: "QA Child Portfolio",
      symbol: "QACHILD",
      buyTax: "1",
      sellTax: "1",
      acc: "50",
      minStrategy: "0.000001",
    },
  });
  const parent = await launchFixture(qa, {
    form: {
      name: "QA Parent Portfolio",
      symbol: "QAPARENT",
      picks: [{ asset: child.launch.createdToken, weight: "100" }],
    },
    funding: { mode: "inKind" },
  });
  return { child, parent };
}

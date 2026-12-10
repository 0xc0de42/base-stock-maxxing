import assert from "node:assert/strict";
import { getAddress, type Addressable } from "ethers";
import type { Page } from "@playwright/test";
import type { ForkContext } from "./fixture.mts";
import type { WalletRequest } from "../../helpers/browser-globals.js";
import { transactionEnvelope } from "../../helpers/wallet-request.cts";
export interface WalletCall {
  method: string;
  chainId: number;
  account: string;
  requestedAtMs: number;
  receiptObservedAtMs?: number;
  gasFeeWei?: bigint;
  nativeValueWei?: bigint;
  destination?: string;
  calldata?: string;
  value?: string;
  nonce?: number;
  hash?: string;
}
export type WalletSentCall = WalletCall & {
  destination: string;
  calldata: string;
  value: string;
  nonce: number;
  hash: string;
};
// All writes use the disposable RPC checked by forkCase and an explicit allowlist.
export async function installWallet(
  tab: Page,
  qa: ForkContext,
  index: number,
  allowed: (string | Addressable)[],
  {
    connected = true,
    afterSend,
  }: {
    connected?: boolean;
    afterSend?: (entry: WalletSentCall) => void | Promise<void>;
  } = {},
) {
  const signer = await qa.signer(index),
    account = signer.address;
  const targets = new Set(
    await Promise.all(
      allowed.map(async (value) =>
        getAddress(
          typeof value === "string" ? value : await value.getAddress(),
        ),
      ),
    ),
  );
  const calls: WalletCall[] = [];
  await tab.exposeFunction(
    "forkWalletRequest",
    async ({ method, params = [] }: WalletRequest) => {
      const entry: WalletCall = {
        method,
        chainId: qa.manifest.chainId,
        account,
        requestedAtMs: Date.now(),
      };
      calls.push(entry);
      if (method === "eth_accounts") return connected ? [account] : [];
      if (method === "eth_requestAccounts") {
        connected = true;
        return [account];
      }
      if (method === "eth_sendTransaction") {
        const tx = transactionEnvelope(params[0]);
        assert(
          connected &&
            getAddress(tx.from) === account &&
            targets.has(getAddress(tx.to)),
        );
        const details = {
          destination: getAddress(tx.to),
          calldata: tx.data,
          value: tx.value,
          nonce: await qa.rpc.getTransactionCount(account, "pending"),
        };
        Object.assign(entry, details);
        const hash: unknown = await qa.rpc.send(method, params);
        assert(typeof hash === "string", "Expected a transaction hash");
        const sent = Object.assign(entry, details, { hash });
        if (afterSend) await afterSend(sent);
        return hash;
      }
      assert(
        /^eth_(?:chainId|blockNumber|get\w+|estimateGas|call|feeHistory|gasPrice|maxPriorityFeePerGas)$/.test(
          method,
        ),
        method,
      );
      return qa.rpc.send(method, params);
    },
  );
  await tab.addInitScript(() => {
    window.ethereum = {
      request: (envelope) => window.forkWalletRequest(envelope),
    };
  });
  return { account, calls };
}

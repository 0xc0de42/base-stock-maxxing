import assert from "node:assert/strict";
import { getAddress } from "ethers";

// Start connected or disconnected and record the exact wallet requests. All writes
// go to the disposable RPC checked by forkCase, and only to explicit destinations.
export async function installWallet(tab, qa, index, allowed, { connected = true, afterSend } = {}) {
  const signer = await qa.signer(index);
  const account = signer.address;
  const targets = new Set(allowed.map(getAddress));
  const calls = [];
  await tab.exposeFunction("forkWalletRequest", async ({ method, params = [] }) => {
    const entry = { method, chainId: qa.manifest.chainId, account, requestedAtMs: Date.now() };
    calls.push(entry);
    if (method === "eth_accounts") return connected ? [account] : [];
    if (method === "eth_requestAccounts") { connected = true; return [account]; }
    if (method === "eth_sendTransaction") {
      const [tx] = params;
      assert(connected && getAddress(tx.from) === account && targets.has(getAddress(tx.to)));
      Object.assign(entry, { destination: getAddress(tx.to), calldata: tx.data, value: tx.value,
        nonce: await qa.rpc.getTransactionCount(account, "pending") });
      entry.hash = await qa.rpc.send(method, params);
      if (afterSend) await afterSend(entry);
      return entry.hash;
    }
    assert(/^eth_(?:chainId|blockNumber|get\w+|estimateGas|call|feeHistory|gasPrice|maxPriorityFeePerGas)$/.test(method), method);
    return qa.rpc.send(method, params);
  });
  await tab.addInitScript(() => { window.ethereum = { request: envelope => window.forkWalletRequest(envelope) }; });
  return { account, calls };
}

import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { buildSync } from "esbuild";
import { Interface } from "ethers";
const compiled = buildSync({ stdin: { contents: 'export * from "./src/fusion/index/client"; export * from "./src/fusion/index/types"; export { errorMessage } from "./src/fusion/live/units";', resolveDir: new URL("../../../frontend/", import.meta.url).pathname },
  bundle: true, platform: "node", format: "cjs", write: false, external: ["ethers"] });
const loaded = { exports: {} };
new Function("require", "module", "exports", compiled.outputFiles[0].text)(createRequire(import.meta.url), loaded, loaded.exports);
const { IndexClient, parseIndexDeployment, normalizePicks, parseSlippage, quoteFingerprint } = loaded.exports;
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", A = "0x1111111111111111111111111111111111111111", B = "0x2222222222222222222222222222222222222222";
const manifest = { schemaVersion:1, issuanceModel:"deposit", executionVersion:2, chainId:31337, settlementToken:USDC, deploymentBlock:10,
  contracts:{factory:A,implementation:B,executor:A} };
const block = {number:12,hash:"0x"+"ab".repeat(32),timestamp:1000};
function quote() {
  const q={kind:"deposit",binding:{account:A,chainId:31337,factory:A,block,deadline:1300n},to:B,data:"0x1234",spender:B,maxUsdc:100n,estimatedUsdc:99n,shares:99n*10n**12n,rows:[]};
  return {...q,fingerprint:quoteFingerprint(q)};
}
test("index manifest is explicitly deposit-driven and canonical USDC only",()=>{
  assert.equal(parseIndexDeployment(manifest).issuanceModel,"deposit");
  for(const patch of [{issuanceModel:"clanker"},{settlementToken:B},{chainId:1},{deploymentBlock:-1},{executionVersion:3}]) assert.throws(()=>parseIndexDeployment({...manifest,...patch}));
});
test("basket weights are strict, duplicate assets rejected, quantities remain integer based",()=>{
  assert.deepEqual(normalizePicks([{address:B,weight:"33.33"},{address:A,weight:"66.67"}]).map(r=>r.weight),[6667n,3333n]);
  assert.throws(()=>normalizePicks([{address:A,weight:"99.99"}]));
  assert.throws(()=>normalizePicks([{address:A,weight:"50"},{address:A,weight:"50"}]));
  assert.throws(()=>normalizePicks([{address:A,weight:"1e2"}]));
  assert.equal(parseSlippage("1"),100n); assert.throws(()=>parseSlippage("0")); assert.throws(()=>parseSlippage("10.01"));
});
test("quote fingerprint binds amounts, account, calldata, chain and route review",()=>{
  const q=quote(); assert.equal(quoteFingerprint(q),q.fingerprint);
  assert.notEqual(quoteFingerprint({...q,maxUsdc:101n}),q.fingerprint);
  assert.notEqual(quoteFingerprint({...q,data:"0xabcd"}),q.fingerprint);
  assert.notEqual(quoteFingerprint({...q,binding:{...q.binding,account:B}}),q.fingerprint);
});
test("execution rejects a changed wallet session before any provider or signer action",async()=>{
  let touched=false;
  const client=new IndexClient(manifest,{});
  client.checkQuote=async()=>{touched=true;};
  await assert.rejects(client.execute(quote(),{},()=>{},()=>false),/Wallet account or network changed/);
  assert.equal(touched,false);
});
test("wallet change while approval is mined blocks the portfolio transaction",async()=>{
  const erc=new Interface(["function balanceOf(address) view returns(uint256)","function allowance(address,address) view returns(uint256)","function approve(address,uint256) returns(bool)"]);
  let active=true,approvalCalls=0,portfolioCalls=0;
  const signer={provider:{getTransactionReceipt:async()=>{active=false;return {status:1,logs:[]};}},call:async tx=>{const call=erc.parseTransaction(tx);return erc.encodeFunctionResult(call.name,[call.name==="balanceOf"?1000n:0n]);},
    sendTransaction:async tx=>{assert.equal(erc.parseTransaction(tx).name,"approve");approvalCalls++;return {hash:"0x"+"01".repeat(32),wait:async()=>{active=false;return {status:1,logs:[]};}};}};
  const client=new IndexClient(manifest,{call:async()=>{portfolioCalls++;}});client.checkQuote=async()=>{};
  await assert.rejects(client.execute(quote(),signer,()=>{},()=>active),/Wallet account or network changed/);
  assert.equal(approvalCalls,1);assert.equal(portfolioCalls,0);
});
test("quote check rejects expired, changed chain, signer and fork bindings",async()=>{
  let current={...block}; const provider={getBlock:async()=>current};
  const client=new IndexClient(manifest,provider); client.validate=async()=>{};
  const signer={getAddress:async()=>A,provider:{getNetwork:async()=>({chainId:31337n}),getBlock:async()=>current}};
  await client.checkQuote(quote(),signer);
  await assert.rejects(client.checkQuote(quote(),{...signer,getAddress:async()=>B}),/Wallet changed/);
  current={...block,timestamp:1301}; await assert.rejects(client.checkQuote(quote(),signer),/expired/);
  current={...block}; await assert.rejects(client.checkQuote(quote(),{...signer,provider:{...signer.provider,getBlock:async()=>({...block,hash:"0x"+"cd".repeat(32)})}}),/different forks/);
  const q=quote();q.binding.chainId=8453;q.fingerprint=quoteFingerprint(q);await assert.rejects(client.checkQuote(q,signer),/Quote changed/);
});

function forkFixture(walletBlock) {
  const provider = { getBlock: async () => block };
  const client = new IndexClient(manifest, provider); client.validate = async () => {};
  const signer = { getAddress: async () => A, provider: { getNetwork: async () => ({ chainId: 31337n }), getBlock: walletBlock } };
  return { client, signer, provider };
}
test("wallet briefly missing the block catches up without a false fork mismatch", async () => {
  let calls = 0;
  const { client, signer } = forkFixture(async () => ++calls === 1 ? null : block);
  await client.checkQuote(quote(), signer);
  assert.equal(calls, 3);
});
test("missing blocks and RPC errors have distinct recoverable errors", async () => {
  for (const [read, reason] of [[async () => null, "behind"], [async () => { throw Error("offline"); }, "rpc"]]) {
    const { client, signer } = forkFixture(read);
    await assert.rejects(client.checkQuote(quote(), signer), e => e.forkReason === reason && e.blockNumber === block.number && e.appHash === block.hash);
  }
});
test("confirmed fork mismatch stops before any approval or submission", async () => {
  let calls = 0;
  const { client, signer } = forkFixture(async () => { calls++; return { ...block, hash: "0x" + "cd".repeat(32) }; });
  signer.sendTransaction = async () => assert.fail("Must not send");
  await assert.rejects(client.execute(quote(), signer), e => e.forkReason === "mismatch" && !!e.walletHash);
  assert.equal(calls, 1);
});
test("fork reset and expiry during wallet catch-up invalidate the quote", async () => {
  for (const reset of [true, false]) {
    let advanced = false;
    const { client, signer, provider } = forkFixture(async () => { advanced = true; return block; });
    provider.getBlock = async tag => advanced && (reset || tag === "latest")
      ? { ...block, ...(reset ? { hash: "0x" + "ee".repeat(32) } : { timestamp: 1301 }) } : block;
    await assert.rejects(client.checkQuote(quote(), signer), reset ? /snapshot changed/ : /expired/);
  }
});
test("shared quote ancestor does not conceal divergence at the current head", async () => {
  const head = { ...block, number: block.number + 1 };
  const { client, signer, provider } = forkFixture(async n => n === block.number ? block : { ...head, hash: "0x" + "cd".repeat(32) });
  provider.getBlock = async tag => tag === block.number ? block : head;
  await assert.rejects(client.checkQuote(quote(), signer), e => e.forkReason === "mismatch" && e.blockNumber === head.number);
});

test("fork errors display recovery guidance instead of an internal reason code", () => {
  const { WalletForkError, errorMessage } = loaded.exports;
  for (const reason of ["behind", "mismatch", "rpc"]) {
    const error = new WalletForkError(reason, block.number, block.hash);
    assert.equal(errorMessage(error), error.message);
    assert.match(errorMessage(error), /[Rr]etry|refresh/);
  }
});

test('small deposits escape rounded exact-output costs without exceeding the budget', async () => {
  const abi = new Interface(['function previewDeposit(uint256) view returns(uint256[])']);
  const provider = {call: async tx => {
    const shares = abi.parseTransaction(tx).args[0];
    return abi.encodeFunctionResult('previewDeposit', [[(shares + 10n**12n - 1n) / 10n**12n]]);
  }};
  const client = new IndexClient(manifest, provider);
  client.market = async () => ({block, closed:false, backingUsdc:10_000_000n, supply:10n**19n,
    holdings:[{token:{address:USDC},route:{kind:'v4',pools:[]}}]});
  client.unchanged = async () => {};
  client.cost = async (_address,_route,amount) => amount;
  const q = await client.prepareDeposit(A, B, '1', '3');
  assert(q.shares > 0n);
  assert(q.estimatedUsdc * 10300n <= q.maxUsdc * 10000n);
  assert.equal(q.maxUsdc, 1_000_000n);
});

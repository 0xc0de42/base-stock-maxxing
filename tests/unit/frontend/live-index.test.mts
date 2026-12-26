import { FEE_VAULT_ABI, INDEX_ERC20_ABI, INDEX_FACTORY_ABI, INDEX_VAULT_ABI } from "../../../frontend/src/fusion/index/abi.ts";
import { defaultForm, type CreateForm, type Snapshot } from "../../../frontend/src/fusion/core.ts";
import { restoreLaunchDraft } from "../../../frontend/src/fusion/create/launchDraft.ts";
import { indexInputFromOriginalForm } from "../../../frontend/src/fusion/index/originalIndexLaunch.ts";
import { testDouble } from "../../helpers/test-double.cts";
import type { JsonRpcProvider, Signer, BlockTag } from "ethers";
import type {
  IndexDeployment,
  IndexQuote,
  IndexRoute,
} from "../../../frontend/src/fusion/index/types.ts";
import { recordValue } from "../../helpers/assert-values.cts";
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { buildSync } from "esbuild";
import { BigNumberish, Interface, ZeroAddress, ZeroHash, keccak256 } from "ethers";
const compiled = buildSync({
  stdin: {
    contents:
      'export * from "./src/fusion/index/client"; export * from "./src/fusion/index/types"; export { errorMessage, hashValue } from "./src/fusion/live/units"; export { journalScope } from "./src/fusion/live/journal";',
    resolveDir: new URL("../../../frontend/", import.meta.url).pathname,
  },
  bundle: true,
  platform: "node",
  format: "cjs",
  write: false,
  external: ["ethers"],
});
const loaded = {
  exports: {} as typeof import("../../../frontend/src/fusion/index/client.ts") &
    typeof import("../../../frontend/src/fusion/index/types.ts") &
    typeof import("../../../frontend/src/fusion/live/journal.ts") &
    typeof import("../../../frontend/src/fusion/live/units.ts"),
};
new Function("require", "module", "exports", compiled.outputFiles[0].text)(
  createRequire(import.meta.url),
  loaded,
  loaded.exports,
);
const {
  IndexClient,
  parseIndexDeployment,
  normalizePicks,
  parseSlippage,
  quoteFingerprint,
} = loaded.exports;
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
  A = "0x1111111111111111111111111111111111111111",
  B = "0x2222222222222222222222222222222222222222";
const manifest: IndexDeployment = {
  schemaVersion: 1,
  issuanceModel: "deposit" as const,
  executionVersion: 2,
  chainId: 31337,
  settlementToken: USDC,
  deploymentBlock: 10,
  contracts: { factory: A, implementation: B, executor: A },
};
const block = { number: 12, hash: "0x" + "ab".repeat(32), timestamp: 1000 };
function quote() {
  const q: Omit<IndexQuote, "fingerprint"> = {
    kind: "deposit" as const,
    binding: { account: A, chainId: 31337, factory: A, block, deadline: 1300n },
    to: B,
    data: "0x1234",
    spender: B,
    maxUsdc: 100n,
    estimatedUsdc: 99n,
    shares: 99n * 10n ** 12n,
    rows: [],
  };
  return { ...q, fingerprint: quoteFingerprint(q) };
}
test("index manifest is explicitly deposit-driven and canonical USDC only", () => {
  assert.equal(parseIndexDeployment(manifest).issuanceModel, "deposit");
  for (const patch of [
    { issuanceModel: "clanker" as const },
    { settlementToken: B },
    { chainId: 1 },
    { deploymentBlock: -1 },
    { executionVersion: 3 },
  ])
    assert.throws(() => parseIndexDeployment({ ...manifest, ...patch }));
});
test("indexed launch review requires a pinned simulation of the exact creation and a funded exit", async () => {
  const indexed = { ...manifest, issuanceModel: "clanker-vault", executionVersion: 5, routePolicyVersion: 1, preview: B };
  assert.throws(() => parseIndexDeployment({ ...manifest, preview: B }));
  assert.throws(() => parseIndexDeployment({ ...indexed, preview: ZeroAddress }));
  assert.throws(() => parseIndexDeployment({ ...indexed, routePolicyVersion: undefined }));
  const abi = new Interface([
    "function predictVault(address,bytes32) returns(address)",
    "function simulate(bytes creation) returns(address,bytes32,uint256,uint256,uint256,uint256)",
  ]);
  const calls: string[] = [];
  let response = (creation: string) => abi.encodeFunctionResult("simulate", [
    A, keccak256(creation), 4_900_000n, 4_802_000n * 10n ** 12n, 2_500_000n, 2_300_000n,
  ]);
  const provider = testDouble<JsonRpcProvider>({
    getBlock: async (tag: BlockTag) => tag === manifest.deploymentBlock ? { ...block, number: tag } : block,
    async call(tx: { to: string; from: string; data: string; blockTag: number }) {
      if (tx.to === A) return abi.encodeFunctionResult("predictVault", [B]);
      assert.equal(tx.to, B);
      assert.equal(tx.from, ZeroAddress);
      assert.equal(tx.blockTag, block.number);
      const [creation] = abi.decodeFunctionData("simulate", tx.data);
      calls.push(creation);
      return response(creation);
    },
  });
  function prepare(deployment: unknown) {
    const client = new IndexClient(parseIndexDeployment(deployment), provider);
    client.validate = async () => {};
    client.token = async address => ({ name: "Asset", symbol: "ABC", decimals: 6, address });
    client.route = async pool => ({ route: { kind: "aerodrome", pool }, ratio: { numerator: 1n, denominator: 1n } });
    client.cost = async (_asset, _route, amount) => amount;
    return client.prepareCreate(B, {
      name: "Weighted", symbol: "W", description: "", budgetUsdc: "5", slippagePercent: "1",
      picks: [{ address: A, weight: "25" }, { address: USDC, weight: "75" }],
    });
  }
  const created = await prepare(indexed);
  assert.deepEqual(calls, [created.data]);
  assert.equal(created.fees?.gross, 4_900_000n);
  assert.equal(created.shares, 4_802_000n * 10n ** 12n);
  assert.throws(() => parseIndexDeployment({ ...indexed, preview: undefined }), /Missing deployment address/);
  response = () => { throw new Error("connection refused"); };
  await assert.rejects(prepare(indexed), /simulation is unavailable/);
  for (const patch of [{ target: B }, { hash: ZeroHash }, { received: 0n }, { deposit: 0n }]) {
    response = creation => abi.encodeFunctionResult("simulate", [
      patch.target ?? A, patch.hash ?? keccak256(creation), 4_900_000n, 4_802_000n * 10n ** 12n,
      patch.deposit ?? 2_500_000n, patch.received ?? 2_300_000n,
    ]);
    await assert.rejects(prepare(indexed), /did not match/);
  }
  response = creation => abi.encodeFunctionResult("simulate", [
    A, keccak256(creation), 5_000_000n, 4_900_000n * 10n ** 12n, 2_500_000n, 2_300_000n,
  ]);
  await assert.rejects(prepare(indexed), /slippage allowance/);
});
test("a refused V3 route stops a launch and a price before there is anything to sign", async () => {
  let chainId = 31337n, hash = block.hash;
  const calls: string[] = [];
  const client = new IndexClient(manifest, testDouble<JsonRpcProvider>({
    getNetwork: async () => ({ chainId }),
    getBlock: async (tag: BlockTag) => ({ ...block, hash: tag === "latest" ? block.hash : hash }),
    call: async (tx: { data: string }) => { calls.push(tx.data); throw new Error("No contract may be read"); },
  }));
  const route: IndexRoute = { kind: "v3", tokens: [USDC, A], fees: [500] };
  client.validate = async () => {};
  client.token = async address => ({ name: "Asset", symbol: "ABC", decimals: 6, address });
  client.route = async () => ({ route: { ...route }, ratio: { numerator: 1n, denominator: 1n } });
  const launch = () => client.prepareCreate(B, {
    name: "Basket", symbol: "B", description: "", budgetUsdc: "5", slippagePercent: "1", picks: [{ address: A, weight: "100" }],
  });
  const price = () => client.cost(A, route, 100n, block);
  chainId = 1n;
  for (const refused of [launch, price])
    await assert.rejects(refused(), { message: "Basket routing requires Base or its local fork." });
  chainId = 31337n;
  hash = ZeroHash;
  for (const refused of [launch, price])
    await assert.rejects(refused(), { message: "Basket quote block changed or is unavailable." });
  assert.deepEqual(calls, []);
});
test("basket weights are strict, duplicate assets rejected, quantities remain integer based", () => {
  const refused = (code: string, message: string) => ({ kind: "error", error: { code, message } });
  assert.deepEqual(
    normalizePicks([
      { address: B, weight: "33.33" },
      { address: A, weight: "66.67" },
    ]),
    { kind: "ok", value: [{ address: A, weight: 6667n }, { address: B, weight: 3333n }] },
  );
  assert.deepEqual(normalizePicks([{ address: A, weight: "99.99" }]),
    refused("WEIGHTS_NOT_WHOLE", "Positive basket weights must total 100%."));
  assert.deepEqual(
    normalizePicks([
      { address: A, weight: "50" },
      { address: A, weight: "50" },
    ]),
    refused("DUPLICATE_ASSET", "Choose each basket asset once."),
  );
  assert.deepEqual(normalizePicks([{ address: A, weight: "1e2" }]),
    refused("INVALID_AMOUNT", "Enter a nonnegative decimal amount"));
  assert.deepEqual(normalizePicks([]), refused("ASSET_COUNT", "Choose one to ten basket assets."));
  assert.deepEqual(normalizePicks([{ address: "0x12", weight: "100" }]), refused("INVALID_ADDRESS", "invalid address"));
  assert.deepEqual(parseSlippage("1"), { kind: "ok", value: 100n });
  for (const text of ["0", "10.01"])
    assert.deepEqual(parseSlippage(text), refused("SLIPPAGE_OUT_OF_RANGE", "Slippage must be between 0.01% and 10%."));
  assert.deepEqual(parseSlippage("0.001"), refused("TOO_MANY_DECIMALS", "This token supports at most 2 decimal places"));
});
test("quote fingerprint binds amounts, account, calldata, chain and route review", () => {
  const q = quote();
  assert.equal(quoteFingerprint(q), q.fingerprint);
  assert.notEqual(quoteFingerprint({ ...q, maxUsdc: 101n }), q.fingerprint);
  assert.notEqual(quoteFingerprint({ ...q, data: "0xabcd" }), q.fingerprint);
  assert.notEqual(
    quoteFingerprint({ ...q, binding: { ...q.binding, account: B } }),
    q.fingerprint,
  );
});
test("execution rejects a changed wallet session before any provider or signer action", async () => {
  let touched = false;
  const client = new IndexClient(
    manifest,
    testDouble<import("ethers").JsonRpcProvider>({}),
  );
  client.checkQuote = async () => {
    touched = true;
    return { kind: "ok", value: block };
  };
  await assert.rejects(
    client.execute({
      q: quote(),
      signer: testDouble<import("ethers").Signer>({}),
      progress: () => {},
      isCurrent: () => false, }
    ),
    /Wallet account or network changed/,
  );
  assert.equal(touched, false);
});
test("submission reads USDC and allowance at the current shared block before requesting approval", async () => {
  const latest = { ...block, number: 13, hash: "0x" + "cd".repeat(32) };
  const tag = (height: BlockTag) => height === block.number ? block : latest;
  const provider = { getBlock: async (height: BlockTag) => tag(height), getNetwork: async () => ({ chainId: 31337n }) };
  const client = new IndexClient(manifest, testDouble<JsonRpcProvider>(provider));
  client.validate = async () => {};
  const token = new Interface(["function balanceOf(address) view returns(uint256)", "function allowance(address,address) view returns(uint256)"]);
  const reads: BlockTag[] = [];
  const signer = testDouble<Signer>({
    provider, getAddress: async () => A,
    call: async (tx: { data: string; blockTag: BlockTag }) => {
      const parsed = token.parseTransaction(tx);
      assert(parsed);
      reads.push(tx.blockTag);
      return token.encodeFunctionResult(parsed.name, [tx.blockTag === block.number ? 100n : 0n]);
    },
  });
  const q = quote();
  q.data = new Interface(["function depositQuote(uint256,uint256,uint256)"])
    .encodeFunctionData("depositQuote", [q.shares, q.maxUsdc, q.binding.deadline]);
  q.fingerprint = quoteFingerprint(q);
  await assert.rejects(client.execute({ q, signer }), /Insufficient USDC.*block 13/);
  assert.deepEqual(reads, [13, 13]);
});
test("a call that differs from its review is refused before the wallet is asked for anything", async () => {
  const vault = new Interface(INDEX_VAULT_ABI);
  const provider = testDouble<JsonRpcProvider>({ getBlock: async () => block, getNetwork: async () => ({ chainId: 31337n }) });
  const client = new IndexClient(manifest, provider);
  client.validate = async () => {};
  const signer = testDouble<Signer>({
    provider, getAddress: async () => A,
    call: () => assert.fail("A refused review reached the approval"),
    sendTransaction: () => assert.fail("A refused review reached the wallet"),
  });
  const reviewed = quote(), { shares, maxUsdc, binding: { deadline } } = reviewed;
  const buy = (...args: bigint[]) => vault.encodeFunctionData("depositQuote", args);
  const limits = "Index call differs from the reviewed limits.";
  const fees = { gross: 99n, total: 0n, protocol: 0n, creator: 0n, accumulation: 0n };
  const stale = { ...fees, weights: [4000, 6000] };
  const replaced = testDouble<typeof fees>({ gross: 99n, total: 0n, protocol: 0n, creator: 0n, other: 0n });
  const unreadable = (() => {
    try { vault.decodeFunctionData("depositQuote", "0x1234"); } catch (error) { return loaded.exports.errorMessage(error); }
    return assert.fail("The call must be unreadable");
  })();
  const refused: Array<[Partial<IndexQuote>, string]> = [
    [{ data: buy(shares, maxUsdc, deadline), fees: stale }, "Fee review does not match the selected deployment."],
    [{ data: buy(shares, maxUsdc, deadline), fees: replaced }, "Fee review does not match the selected deployment."],
    [{ data: "0x1234" }, unreadable],
    [{ data: buy(shares + 1n, maxUsdc, deadline) }, limits],
    [{ data: buy(shares, maxUsdc + 1n, deadline) }, limits],
    [{ data: buy(shares, maxUsdc, deadline + 1n) }, limits],
    [{ data: buy(shares, maxUsdc, deadline), spender: A }, limits],
    [{ kind: "redeem", spender: undefined, data: vault.encodeFunctionData("redeemQuote", [shares, 0n, deadline]) }, limits],
  ];
  for (const [change, message] of refused) {
    const q = { ...reviewed, ...change };
    q.fingerprint = quoteFingerprint(q);
    await assert.rejects(client.execute({ q, signer }), { message });
  }
});
test("wallet change while approval is mined blocks the portfolio transaction", async () => {
  const erc = new Interface([
    "event Approval(address indexed owner,address indexed spender,uint256 amount)",
    "function balanceOf(address) view returns(uint256)",
    "function allowance(address,address) view returns(uint256)",
    "function approve(address,uint256) returns(bool)",
  ]);
  let active = true,
    approvalCalls = 0,
    portfolioCalls = 0;
  const submitted = "0x" + "01".repeat(32);
  const provider = {
    getTransactionCount: async () => 3,
    getNetwork: async () => ({ chainId: 31337n }),
    getBlock: async (tag: BlockTag) => ({ ...block, number: typeof tag === "number" ? tag : block.number }),
    getTransaction: async () => ({
      hash: submitted, chainId: 31337n, from: A, to: USDC, blockNumber: block.number, blockHash: block.hash,
      data: erc.encodeFunctionData("approve", [B, 100n]), value: 0n, nonce: 3,
    }),
  };
  const signer = {
    provider,
    getAddress: async () => A,
    call: async (tx: { data: string; value?: BigNumberish; blockTag?: BlockTag }) => {
      const call = erc.parseTransaction(tx);
      if (call?.name === "balanceOf" || call?.name === "allowance")
        assert.equal(tx.blockTag, block.number, "Wallet funding reads must use the verified quote block");
      return erc.encodeFunctionResult(call!.name, [
        call!.name === "balanceOf" ? 1000n : call!.name === "approve" ? 1n : 0n,
      ]);
    },
    sendTransaction: async (tx: { data: string; value?: BigNumberish }) => {
      assert.equal(erc.parseTransaction(tx)!.name, "approve");
      approvalCalls++;
      return {
        hash: submitted, nonce: 3,
        wait: async () => {
          active = false;
          return { hash: submitted, status: 1, blockNumber: block.number, blockHash: block.hash, from: A, to: USDC,
            logs: [{ address: USDC, ...erc.encodeEventLog("Approval", [A, B, 100n]) }] };
        },
      };
    },
  };
  const client = new IndexClient(
    manifest,
    testDouble<import("ethers").JsonRpcProvider>({
      ...provider,
      call: async () => {
        portfolioCalls++;
        return "0x";
      },
    }),
  );
  client.checkQuote = async () => ({ kind: "ok", value: block });
  const prepared = quote();
  prepared.data = new Interface(["function depositQuote(uint256,uint256,uint256)"])
    .encodeFunctionData("depositQuote", [prepared.shares, prepared.maxUsdc, prepared.binding.deadline]);
  prepared.fingerprint = quoteFingerprint(prepared);
  await assert.rejects(
    client.execute({
      q: prepared,
      signer: testDouble<import("ethers").Signer>(signer),
      progress: () => {},
      isCurrent: () => active, }
    ),
    /Wallet account or network changed/,
  );
  assert.equal(approvalCalls, 1);
  assert.equal(portfolioCalls, 0);
});
test("a purchase stops at every refusal between its review and the wallet's prompt", async () => {
  const token = new Interface([...INDEX_ERC20_ABI, "event Approval(address indexed owner,address indexed spender,uint256 amount)"]);
  const vault = new Interface(INDEX_VAULT_ABI);
  const hash = "0x" + "01".repeat(32), moved = { ...block, number: 13, hash: keccak256("0x13") };
  interface Situation {
    /** What the wallet reads as the allowance, one value per read. The last one repeats. */
    allowance: bigint[];
    /** What the app reads as the allowance after the approval. */
    granted?: bigint;
    approves?: boolean;
    mined?: number;
    latest?: number;
    /** The heads that the quote check answers with, instead of a real check. The last one repeats. */
    checked?: Array<typeof block>;
  }
  async function buy({ allowance, granted = 100n, approves = true, mined = block.number, latest = block.number, checked }: Situation) {
    const next = <T,>(values: T[]) => (values.length > 1 ? values.shift()! : values[0]);
    const sent: string[] = [];
    let simulations = 0;
    const provider = testDouble<JsonRpcProvider>({
      getTransactionCount: async () => 3,
      getNetwork: async () => ({ chainId: 31337n }),
      getBlock: async (tag: BlockTag) =>
        checked?.find((head) => head.number === tag) ?? { ...block, number: typeof tag === "number" ? tag : latest },
      estimateGas: async () => 100n,
      getTransaction: async () => ({
        hash, chainId: 31337n, from: A, to: USDC, blockNumber: mined, blockHash: block.hash,
        data: token.encodeFunctionData("approve", [B, 100n]), value: 0n, nonce: 3,
      }),
      call: async (tx: { to: string; data: string }) => {
        if (tx.to === USDC) return token.encodeFunctionResult("allowance", [granted]);
        simulations++;
        return "0x";
      },
    });
    const signer = testDouble<Signer>({
      provider, getAddress: async () => A,
      call: async (tx: { data: string }) => {
        const name = token.parseTransaction(tx)!.name;
        return token.encodeFunctionResult(name, [name === "approve" ? approves : name === "balanceOf" ? 100n : next(allowance)]);
      },
      sendTransaction: async (tx: { to: string; data: string }) => {
        sent.push((tx.to === USDC ? token : vault).parseTransaction(tx)!.name);
        if (tx.to !== USDC) throw new Error("offline");
        const receipt = { hash, status: 1, blockNumber: mined, blockHash: block.hash, from: A, to: USDC,
          logs: [{ address: USDC, ...token.encodeEventLog("Approval", [A, B, 100n]) }] };
        return { hash, nonce: 3, wait: async () => receipt };
      },
    });
    const client = new IndexClient(manifest, provider);
    client.validate = async () => {};
    if (checked) client.checkQuote = async () => ({ kind: "ok", value: next(checked) });
    const q = quote();
    q.data = vault.encodeFunctionData("depositQuote", [q.shares, q.maxUsdc, q.binding.deadline]);
    q.fingerprint = quoteFingerprint(q);
    const message = await client.execute({ q, signer }).then(() => "accepted", loaded.exports.errorMessage);
    return { message, sent, simulations };
  }
  const offline = "Wallet submission outcome unknown. Check wallet activity before retrying. offline";
  assert.deepEqual(await buy({ allowance: [100n] }), { message: offline, sent: ["depositQuote"], simulations: 1 });
  assert.deepEqual(await buy({ allowance: [0n, 0n, 100n] }), { message: offline, sent: ["approve", "depositQuote"], simulations: 1 });

  const changed = "Quote changed. Prepare it again.", unapproved = "Approval did not establish the reviewed allowance.";
  const refused: Array<[string, Situation, { message: string; sent: string[]; simulations: number }]> = [
    ["the token refuses the approval", { allowance: [0n], approves: false },
      { message: "USDC approval simulation failed.", sent: [], simulations: 0 }],
    ["an allowance appeared before the approval", { allowance: [0n, 100n] },
      { message: changed, sent: [], simulations: 0 }],
    ["the approval's block is not visible yet", { allowance: [0n], mined: 13 },
      { message: "Waiting for a canonical approval block. Refresh the review shortly.", sent: ["approve"], simulations: 0 }],
    ["the approval granted too little", { allowance: [0n], granted: 99n },
      { message: unapproved, sent: ["approve"], simulations: 0 }],
    ["the next quote check is behind the approval", { allowance: [0n], mined: 13, latest: 13, checked: [block] },
      { message: "The RPC is behind the confirmed approval.", sent: ["approve"], simulations: 0 }],
    ["the allowance is gone at a new head", { allowance: [100n, 99n], checked: [block, moved] },
      { message: unapproved, sent: [], simulations: 0 }],
    ["the allowance is gone right before the signature", { allowance: [100n, 99n] },
      { message: unapproved, sent: [], simulations: 1 }],
  ];
  for (const [reason, situation, expected] of refused) assert.deepEqual(await buy(situation), expected, reason);
});
test("a withdrawal of basket assets stops when the vault would now return less", async () => {
  const vault = new Interface(INDEX_VAULT_ABI);
  let amounts = [100n], sends = 0;
  const provider = testDouble<JsonRpcProvider>({
    getTransactionCount: async () => 3,
    getNetwork: async () => ({ chainId: 31337n }),
    getBlock: async (tag: BlockTag) => ({ ...block, number: typeof tag === "number" ? tag : block.number }),
    estimateGas: async () => 100n,
    call: async (tx: { data: string }) =>
      vault.parseTransaction(tx)!.name === "previewRedeem" ? vault.encodeFunctionResult("previewRedeem", [amounts]) : "0x",
  });
  const signer = testDouble<Signer>({
    provider, getAddress: async () => A,
    sendTransaction: async () => { sends++; throw new Error("offline"); },
  });
  const client = new IndexClient(manifest, provider);
  client.validate = async () => {};
  const { spender: _none, ...reviewed } = quote();
  const q: IndexQuote = { ...reviewed, kind: "redeemInKind", maxUsdc: 0n,
    rows: [{ token: { address: USDC, name: "USD Coin", symbol: "USDC", decimals: 6 }, amount: 100n, route: { kind: "v4", pools: [] } }],
    data: vault.encodeFunctionData("redeemInKind", [reviewed.shares, reviewed.binding.deadline]) };
  q.fingerprint = quoteFingerprint(q);
  for (const fewer of [[99n], []]) {
    amounts = fewer;
    await assert.rejects(client.execute({ q, signer }), { message: "Redemption amounts changed. Review the basket again." });
  }
  assert.equal(sends, 0);
  amounts = [100n];
  await assert.rejects(client.execute({ q, signer }), /outcome unknown/);
  assert.equal(sends, 1);
});
test("a launch stops when its simulation returns another vault or the chain moves before the signature", async () => {
  const factory = new Interface(INDEX_FACTORY_ABI), token = new Interface(INDEX_ERC20_ABI);
  const next = { ...block, number: 13, hash: keccak256("0x13") };
  let head = block, vault = B, moves = false, sends = 0;
  const provider = testDouble<JsonRpcProvider>({
    getNetwork: async () => ({ chainId: 31337n }),
    getTransactionCount: async () => 0,
    getBlock: async (tag: BlockTag) => (tag === "latest" || tag === next.number ? head : { ...block, number: Number(tag) }),
    estimateGas: async () => {
      if (moves) head = next;
      return 100n;
    },
    call: async (tx: { data: string }) => {
      const name = factory.parseTransaction(tx)!.name;
      return factory.encodeFunctionResult(name, [name === "createPortfolio" ? vault : B]);
    },
  });
  const client = new IndexClient(manifest, provider);
  client.validate = async () => {};
  client.token = async address => ({ address, name: "USD Coin", symbol: "USDC", decimals: 6 });
  const quoted = await client.prepareCreate(A, {
    name: "Basket", symbol: "B", description: "", budgetUsdc: "5", slippagePercent: "1", picks: [{ address: USDC, weight: "100" }],
  });
  const signer = testDouble<Signer>({
    provider, getAddress: async () => A,
    call: async (tx: { data: string }) => token.encodeFunctionResult(token.parseTransaction(tx)!.name, [quoted.maxUsdc]),
    sendTransaction: async () => { sends++; throw new Error("offline"); },
  });
  vault = A;
  await assert.rejects(client.execute({ q: quoted, signer }), { message: "Index creation simulation returned a different vault." });
  vault = B;
  moves = true;
  await assert.rejects(client.execute({ q: quoted, signer }), { message: "Quote changed. Prepare it again." });
  assert.equal(sends, 0);
  moves = false;
  head = block;
  await assert.rejects(client.execute({ q: quoted, signer }), /outcome unknown/);
  assert.equal(sends, 1);
});
test("quote check rejects expired, changed chain, signer and fork bindings", async () => {
  let current = { ...block };
  const provider = { getBlock: async () => current };
  const client = new IndexClient(
    manifest,
    testDouble<import("ethers").JsonRpcProvider>(provider),
  );
  client.validate = async () => {};
  const signer = {
    getAddress: async () => A,
    provider: {
      getNetwork: async () => ({ chainId: 31337n }),
      getBlock: async () => current,
    },
  };
  const wallet = testDouble<Signer>(signer);
  const refused = (code: string, message: string) => ({ kind: "error", error: { code, message } });
  assert.deepEqual(await client.checkQuote(quote(), wallet), { kind: "ok", value: block });
  const walletChanged = refused("WALLET_CHANGED", "Wallet changed. Prepare the quote again.");
  assert.deepEqual(
    await client.checkQuote(quote(), testDouble<Signer>({ ...signer, getAddress: async () => B })), walletChanged);
  assert.deepEqual(await client.checkQuote(quote(), testDouble<Signer>({ getAddress: async () => A })), walletChanged);
  assert.deepEqual(await client.checkQuote(quote(), testDouble<Signer>({
    ...signer, provider: testDouble<JsonRpcProvider>({ ...signer.provider, getNetwork: async () => ({ chainId: 1n }) }),
  })), walletChanged);
  const expired = refused("QUOTE_EXPIRED", "Quote expired. Prepare it again.");
  for (const late of [{ timestamp: 1301 }, { number: block.number + 21 }]) {
    current = { ...block, ...late };
    assert.deepEqual(await client.checkQuote(quote(), wallet), expired);
    assert.deepEqual(await client.checkQuote(quote(), wallet, "recover"), { kind: "ok", value: current },
      "A sent transaction is recovered after its review expired");
  }
  current = { ...block };
  const elsewhere = await client.checkQuote(quote(), testDouble<Signer>({
    ...signer,
    provider: testDouble<JsonRpcProvider>({
      ...signer.provider,
      getBlock: async () => ({ ...block, hash: "0x" + "cd".repeat(32) }),
    }),
  }));
  assert(elsewhere.kind === "error");
  assert.equal(elsewhere.error.code, "WALLET_FORK");
  assert.match(elsewhere.error.message, /different forks/);
  const q = quote();
  q.binding.chainId = 8453;
  q.fingerprint = quoteFingerprint(q);
  const quoteChanged = refused("QUOTE_CHANGED", "Quote changed. Prepare it again.");
  assert.deepEqual(await client.checkQuote(q, wallet), quoteChanged);
  assert.deepEqual(await client.checkQuote({ ...quote(), maxUsdc: 101n }, wallet), quoteChanged);
});
test("a quote that no longer belongs to the wallet or the chain never reaches the wallet", async () => {
  let head = block;
  const provider = testDouble<JsonRpcProvider>({ getBlock: async () => head, getNetwork: async () => ({ chainId: 31337n }) });
  const client = new IndexClient(manifest, provider);
  client.validate = async () => {};
  const wallet = (account: string, connected = provider) => testDouble<Signer>({
    provider: connected, getAddress: async () => account,
    call: () => assert.fail("A refused quote reached the approval"),
    sendTransaction: () => assert.fail("A refused quote reached the wallet"),
  });
  await assert.rejects(client.execute({ q: quote(), signer: wallet(B) }), { message: "Wallet changed. Prepare the quote again." });
  await assert.rejects(client.execute({ q: { ...quote(), maxUsdc: 101n }, signer: wallet(A) }), { message: "Quote changed. Prepare it again." });
  const fork = testDouble<JsonRpcProvider>({
    getNetwork: async () => ({ chainId: 31337n }), getBlock: async () => ({ ...block, hash: ZeroHash }),
  });
  await assert.rejects(client.execute({ q: quote(), signer: wallet(A, fork) }), loaded.exports.WalletForkError);
  head = { ...block, timestamp: 1301 };
  await assert.rejects(client.execute({ q: quote(), signer: wallet(A) }), { message: "Quote expired. Prepare it again." });
});
test("an indexed quote is refused when its deployment changed or the chain moved on", async () => {
  let anchored = true, pending: { timestamp: number } | null = { timestamp: 1001 }, anchorReads = 0;
  const provider = testDouble<JsonRpcProvider>({
    getNetwork: async () => ({ chainId: 31337n }),
    getBlock: async (tag: BlockTag) => {
      if (tag === "pending") return pending;
      if (tag !== manifest.deploymentBlock) return block;
      anchorReads++;
      return anchored ? { ...block, number: tag } : null;
    },
  });
  const deployment: IndexDeployment = {
    ...manifest, issuanceModel: "clanker-vault", chainId: 31337, executionVersion: 5, routePolicyVersion: 1, preview: B,
  };
  const client = new IndexClient(deployment, provider);
  client.validate = async () => {};
  const signer = testDouble<Signer>({ provider, getAddress: async () => A });
  const scope = await loaded.exports.acceptedInput(await loaded.exports.journalScope(client, A));
  const bound = (change: Partial<IndexQuote["binding"]> = {}) => {
    const q = quote();
    q.binding = { ...q.binding, manifestHash: loaded.exports.hashValue(deployment), scope, ...change };
    return { ...q, fingerprint: quoteFingerprint(q) };
  };
  const refused = (code: string, message: string) => ({ kind: "error", error: { code, message } });
  assert.deepEqual(await client.checkQuote(bound(), signer), { kind: "ok", value: block });

  const changed = refused("DEPLOYMENT_CHANGED", "The deployment changed. Prepare the quote again.");
  assert.deepEqual(await client.checkQuote(bound({ scope: ZeroHash }), signer), changed);
  assert.deepEqual(await client.checkQuote(bound({ scope: undefined }), signer), changed);
  anchorReads = 0;
  assert.deepEqual(await client.checkQuote(bound({ manifestHash: undefined, scope: undefined }), signer), changed);
  assert.equal(anchorReads, 0);
  anchored = false;
  assert.deepEqual(await client.checkQuote(bound(), signer),
    refused("DEPLOYMENT_UNVERIFIED", "The RPC cannot verify this deployment block yet."));
  anchored = true;

  const advanced = refused("CHAIN_ADVANCED", "The chain advanced or this review expired. Review again.");
  for (const next of [null, { timestamp: 1300 }]) {
    pending = next;
    assert.deepEqual(await client.checkQuote(bound(), signer), advanced);
    assert.deepEqual(await client.checkQuote(bound(), signer, "recover"), { kind: "ok", value: block });
  }
});

function forkFixture(
  walletBlock: (tag: BlockTag) => Promise<typeof block | null>,
) {
  const provider = { getBlock: async (_tag: BlockTag) => block };
  const client = new IndexClient(
    manifest,
    testDouble<import("ethers").JsonRpcProvider>(provider),
  );
  client.validate = async () => {};
  const signer = testDouble<Signer>({
    getAddress: async () => A,
    provider: {
      getNetwork: async () => ({ chainId: 31337n }),
      getBlock: walletBlock,
    },
  });
  return { client, signer, provider };
}
test("wallet briefly missing the block catches up without a false fork mismatch", async () => {
  let calls = 0;
  const { client, signer } = forkFixture(async () =>
    ++calls === 1 ? null : block,
  );
  assert.deepEqual(await client.checkQuote(quote(), signer), { kind: "ok", value: block });
  assert.equal(calls, 3);
});
test("missing blocks and RPC errors have distinct recoverable errors", async () => {
  const offline = new Error("offline");
  for (const [read, reason, cause] of [
    [async () => null, "behind", undefined],
    [
      async () => {
        throw offline;
      },
      "rpc",
      offline,
    ],
  ] as const) {
    const { client, signer } = forkFixture(read);
    const checked = await client.checkQuote(quote(), signer);
    assert(checked.kind === "error" && checked.error.code === "WALLET_FORK");
    const { fork, message } = checked.error;
    assert.deepEqual([fork.forkReason, fork.blockNumber, fork.appHash], [reason, block.number, block.hash]);
    assert.equal(message, fork.message);
    assert.equal(checked.error.cause, cause);
  }
});
test("confirmed fork mismatch stops before any approval or submission", async () => {
  let calls = 0;
  const { client, signer } = forkFixture(async () => {
    calls++;
    return { ...block, hash: "0x" + "cd".repeat(32) };
  });
  signer.sendTransaction = async () => assert.fail("Must not send");
  await assert.rejects(
    client.execute({ q: quote(), signer }),
    (e) =>
      recordValue(e).forkReason === "mismatch" && !!recordValue(e).walletHash,
  );
  assert.equal(calls, 1);
});
test("fork reset and expiry during wallet catch-up invalidate the quote", async () => {
  for (const reset of [true, false]) {
    let advanced = false;
    const { client, signer, provider } = forkFixture(async () => {
      advanced = true;
      return block;
    });
    provider.getBlock = async (tag: BlockTag) =>
      advanced && (reset || tag === "latest")
        ? {
            ...block,
            ...(reset ? { hash: "0x" + "ee".repeat(32) } : { timestamp: 1301 }),
          }
        : block;
    // A replaced block is a failed read of the app's own chain, so it still rejects.
    if (reset) await assert.rejects(client.checkQuote(quote(), signer), /snapshot changed/);
    else
      assert.deepEqual(await client.checkQuote(quote(), signer), {
        kind: "error", error: { code: "QUOTE_EXPIRED", message: "Quote expired. Prepare it again." },
      });
  }
});
test("shared quote ancestor does not conceal divergence at the current head", async () => {
  const head = { ...block, number: block.number + 1 };
  const { client, signer, provider } = forkFixture(async (n: BlockTag) =>
    n === block.number ? block : { ...head, hash: "0x" + "cd".repeat(32) },
  );
  provider.getBlock = async (tag: BlockTag) =>
    tag === block.number ? block : head;
  const checked = await client.checkQuote(quote(), signer);
  assert(checked.kind === "error" && checked.error.code === "WALLET_FORK");
  assert.deepEqual([checked.error.fork.forkReason, checked.error.fork.blockNumber], ["mismatch", head.number]);
});

test("fork errors display recovery guidance instead of an internal reason code", () => {
  const { WalletForkError, errorMessage } = loaded.exports;
  for (const reason of ["behind", "mismatch", "rpc"] as const) {
    const error = new WalletForkError(reason, block.number, block.hash);
    assert.equal(errorMessage(error), error.message);
    assert.match(errorMessage(error), /[Rr]etry|refresh/);
  }
});

test("small deposits escape rounded exact-output costs without exceeding the budget", async () => {
  const abi = new Interface([
    "function previewDeposit(uint256) view returns(uint256[])",
  ]);
  const provider = {
    call: async (tx: { data: string; value?: BigNumberish }) => {
      const shares = abi.parseTransaction(tx)!.args[0];
      return abi.encodeFunctionResult("previewDeposit", [
        [(shares + 10n ** 12n - 1n) / 10n ** 12n],
      ]);
    },
  };
  const client = new IndexClient(
    manifest,
    testDouble<import("ethers").JsonRpcProvider>(provider),
  );
  client.market = async () => ({
    address: A,
    name: "Fixture",
    symbol: "F",
    metadataURI: "",
    creator: B,
    userShares: 0n,
    block,
    closed: false,
    backingUsdc: 10_000_000n,
    supply: 10n ** 19n,
    holdings: [
      {
        token: { address: USDC, name: "USD Coin", symbol: "USDC", decimals: 6 },
        amount: 10_000_000n,
        route: { kind: "v4" as const, pools: [] },
      },
    ],
  });
  client.unchanged = async () => {};
  client.cost = async (_address, _route, amount) => amount;
  const q = await client.prepareDeposit(A, B, "1", "3");
  assert(q.shares > 0n);
  assert(q.estimatedUsdc * 10300n <= q.maxUsdc * 10000n);
  assert.equal(q.maxUsdc, 1_000_000n);
});

test("a restored launch recovers only its original purchase before expiry, funding or simulation checks", async () => {
  const factory = new Interface(INDEX_FACTORY_ABI), vault = new Interface(INDEX_VAULT_ABI);
  const erc = new Interface([...INDEX_ERC20_ABI, "event Transfer(address indexed from,address indexed to,uint256 amount)"]);
  const latest = { ...block, number: 55, timestamp: 2000, hash: keccak256("0x55") };
  const hash = keccak256("0x11");
  const calls = { funding: 0, simulation: 0, sends: 0 };
  let head = block, available = false;
  const results: Record<string, unknown> = { predictVault: B, isVault: true, vaultOf: B, creator: A, factory: A,
    executor: A, settlementToken: USDC, constituents: [USDC], executionRoute: [0, [], [], []], createPortfolio: B };
  const provider = testDouble<JsonRpcProvider>({
    getNetwork: async () => ({ chainId: 31337n }),
    getBlock: async (tag: BlockTag) => tag === "latest" || tag === latest.number ? head
      : { ...block, number: tag },
    getTransactionCount: async () => 0,
    estimateGas: async () => 100n,
    call: async (tx: { to: string; data: string }) => {
      const abi = tx.to === A ? factory : vault;
      const parsed = abi.parseTransaction(tx);
      assert.ok(parsed);
      if (parsed.name === "createPortfolio") calls.simulation++;
      return abi.encodeFunctionResult(parsed.name, [results[parsed.name]]);
    },
  });
  const client = new IndexClient(manifest, provider);
  client.validate = async () => {};
  client.token = async address => ({ address, name: "USD Coin", symbol: "USDC", decimals: 6 });
  const snapshot = testDouble<Snapshot>({ mode: "live" });
  const form: CreateForm = { ...defaultForm(snapshot), name: "Portfolio", symbol: "PF", picks: [{ asset: USDC, weight: "100" }] };
  const input = indexInputFromOriginalForm(form, "5");
  const original = await client.prepareCreate(A, input);
  const tx = { hash, data: original.data, from: A, to: A, chainId: 31337n, value: 0n,
    nonce: 0, blockNumber: block.number, blockHash: block.hash };
  const receipt = { ...tx, status: 1, logs: [
    { address: B, ...erc.encodeEventLog("Transfer", [ZeroAddress, A, original.shares]) },
    { address: A, ...factory.encodeEventLog("PortfolioCreated", [A, B, B, original.shares, original.estimatedUsdc]) },
    { address: B, ...vault.encodeEventLog("Deposited", [A, original.shares, original.estimatedUsdc, [original.rows[0].amount]]) },
  ] };
  provider.getTransaction = async () => testDouble<import("ethers").TransactionResponse>(tx);
  provider.getTransactionReceipt = async () => available ? testDouble<import("ethers").TransactionReceipt>(receipt) : null;
  const signer = testDouble<Signer>({
    provider, getAddress: async () => A,
    call: async (request: { data: string }) => {
      calls.funding++;
      const parsed = erc.parseTransaction(request);
      assert.ok(parsed);
      return erc.encodeFunctionResult(parsed.name, [head === block ? original.maxUsdc : 0n]);
    },
    sendTransaction: async () => {
      calls.sends++;
      return { hash, nonce: 0, wait: async () => { throw new Error("receipt offline"); } };
    },
  });
  await assert.rejects(client.execute({ q: original, signer }), /Tracking continues/);
  const initial = { ...calls };
  assert.equal(initial.sends, 1);
  head = latest;
  const saved = restoreLaunchDraft(JSON.parse(JSON.stringify({ form })));
  assert.ok(saved?.form.draftId);
  const restored = await client.prepareCreate(A, indexInputFromOriginalForm({ ...defaultForm(snapshot), ...saved.form }, "5"));
  assert.notEqual(original.fingerprint, restored.fingerprint);
  assert.equal(original.intentId, restored.intentId);
  const another = await client.prepareCreate(A, indexInputFromOriginalForm({ ...form, draftId: defaultForm(snapshot).draftId }, "5"));
  assert.notEqual(another.intentId, original.intentId);
  const edited = await client.prepareCreate(A, { ...input, symbol: "NEW" });
  assert.notEqual(edited.intentId, original.intentId);
  await assert.rejects(client.execute({ q: another, signer }), /unresolved/);
  await assert.rejects(client.execute({ q: original, signer }), /unresolved/);
  available = true;
  await assert.rejects(client.execute({ q: { ...original, shares: 1n }, signer }), /Quote changed/);
  await assert.rejects(client.execute({ q: original, signer: testDouble<Signer>({ provider, getAddress: async () => B }) }), /Wallet changed/);
  const changed = new IndexClient({ ...manifest, contracts: { ...manifest.contracts, executor: B } }, provider);
  await assert.rejects(changed.execute({ q: original, signer }), /Quote changed/);
  assert.equal((await client.executeLaunch(restored, signer, () => {}, () => true)).hash, hash);
  assert.equal((await client.execute({ q: original, signer })).hash, hash);
  assert.equal((await client.execute({ q: restored, signer })).hash, hash);
  assert.deepEqual(calls, initial);
  for (const fresh of [another, edited]) await assert.rejects(client.execute({ q: fresh, signer }), /Insufficient USDC/);
  assert.ok(calls.funding > initial.funding);
  assert.equal(calls.sends, 1);
});

test("fee deposit sizing reuses one market snapshot while repricing smaller share amounts", async () => {
  const abi = new Interface(FEE_VAULT_ABI);
  const previews: bigint[] = [];
  const provider = testDouble<JsonRpcProvider>({
    getBlock: async () => block,
    call: async (tx: { data: string }) => {
      const call = abi.parseTransaction(tx);
      assert.ok(call);
      switch (call.name) {
        case "previewDeposit":
          previews.push(call.args[0]);
          return abi.encodeFunctionResult(call.name, [[call.args[0]]]);
        case "previewCash": return abi.encodeFunctionResult(call.name, [0n]);
        case "fees": return abi.encodeFunctionResult(call.name, [2_000_000n, 2_000_000n, 7000n]);
        case "previewFee": {
          const total = (BigInt(call.args[0]) + 49n) / 50n;
          return abi.encodeFunctionResult(call.name, [[total, total, 0n, 0n]]);
        }
        default: assert.fail(call.name);
      }
    },
  });
  const client = new IndexClient({ ...manifest, chainId: 31337, issuanceModel: "clanker-vault", executionVersion: 5 }, provider);
  let snapshots = 0;
  client.market = async () => {
    snapshots++;
    return {
      address: B, name: "Fixture", symbol: "F", metadataURI: "", creator: A, userShares: 0n,
      block, closed: false, backingUsdc: 10_000_000n, supply: 10_000_000n,
      holdings: [{ token: { address: USDC, name: "USD Coin", symbol: "USDC", decimals: 6 },
        amount: 10_000_000n, route: { kind: "v4", pools: [] } }],
    };
  };
  const result = await client.prepareDeposit(A, B, "10000", "1");
  assert.equal(snapshots, 1);
  assert.ok(previews.length > 1 && previews[0] > result.shares);
  assert.equal(previews.at(-1), result.shares);
  assert.equal(result.rows[0].amount, result.shares);
  assert.ok(result.estimatedUsdc * 101n <= result.maxUsdc * 100n);
});

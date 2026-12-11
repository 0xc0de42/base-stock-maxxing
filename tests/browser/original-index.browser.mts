import { catalogQuery, catalogToken, fulfillCatalog } from "../helpers/catalog-snapshot.mts";
import { browserPage } from "../helpers/browser-runtime.cts";
import type { WalletRequest } from "../helpers/browser-globals.js";
import { transactionEnvelope } from "../helpers/wallet-request.cts";
import { decodedEvent } from "../helpers/event-log.cts";
import { recordValue, stringValue } from "../helpers/assert-values.cts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, writeFile, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, expect as baseExpect, Page } from "@playwright/test";
import { Contract, JsonRpcProvider, getAddress, Interface } from "ethers";
import { WalletListener } from "../helpers/browser-globals.js";

const root = fileURLToPath(new URL("../../", import.meta.url));
const origin = new URL(process.env.FRONTEND_URL || "http://127.0.0.1:3228");
const endpoint = new URL(
  process.env.LOCAL_BASE_RPC_URL || "http://127.0.0.1:21886",
);
for (const u of [origin, endpoint])
  assert.equal(u.href, `http://127.0.0.1:${u.port}/`);
const dir = path.resolve(
  process.env.EVIDENCE_DIR || path.join(root, "test-results/original-index-ui"),
);
await mkdir(dir, { recursive: true });
const rpc = new JsonRpcProvider(endpoint.href, undefined, { cacheTimeout: -1 });
const browser = await chromium.launch();
let snapshot, page!: Page;
const expect = baseExpect.configure({ timeout: 120000 });
const evidence: {
  status: string;
  requests: Array<{
    from: string;
    to: string;
    chainId?: string;
    data: string;
    value: string;
    gas?: string;
    gasPrice?: string;
    nonce?: string;
    method: "eth_sendTransaction";
  }>;
  pageErrors: Array<string>;
  metadata?: { uri: unknown; imagePreserved: true; reloadPixels?: boolean };
  creation?: {
    walletBeforeUsdcRaw: string;
    walletAfterUsdcRaw: string;
    refundUsdcRaw: string;
    gasUsed: string;
    vault: unknown;
    hash: string;
    shares: unknown;
    spentUsdcRaw: unknown;
    allSharesToCreator: true;
    constituents: `0x${string}`[];
  };
  depositQuote?: boolean;
  rowLifecycle?: boolean;
  walletChange?: { approvalHash: unknown; stoppedAfterApproval: true };
  error?: {};
  body?: string;
} = { status: "failed", requests: [], pageErrors: [] };
const assets = [
  {
    token: "0x9Cb41FD9dC6891BAe8187029461bfAADF6CC0C69",
    symbol: "NOICE",
    name: "NOICE",
  },
  process.env.INDEX_MIXED_BANKR === "1"
    ? {
        token: "0x7da8dE695e6fC0A8e53e764108f613896912E9B2",
        symbol: "PINKY",
        name: "PINKY",
      }
    : {
        token: "0xc6113b61cCf7184C44C12016E6739ac40f48CcCC",
        symbol: "TEST",
        name: "TEST",
      },
];
try {
  assert.equal((await rpc.getNetwork()).chainId, 31337n);
  const config = await (await fetch(new URL("/api/config", origin))).json();
  const manifest = config.indexDeployment ?? config.manifest;
  assert.equal(manifest.issuanceModel, "deposit");
  snapshot = await rpc.send("evm_snapshot", []);
  await rpc.send("evm_mine", []);
  const [original, second] = (await rpc.send("eth_accounts", []))
    .slice(2, 4)
    .map(getAddress);
  let current = original,
    guard = false,
    switched = false,
    approvalHash: unknown;
  const erc20 = new Interface([
    "function approve(address,uint256) returns(bool)",
  ]);
  page = await browserPage(
    browser.newPage({ viewport: { width: 1280, height: 1100 } }),
  );
  page.setDefaultTimeout(120000);
  page.on("pageerror", (e) => evidence.pageErrors.push(e.message));
  await page.route("**/api/v1/assets?*", route => {
    const query = catalogQuery(route.request().url());
    return fulfillCatalog(route, assets
      .map(asset => catalogToken(asset, asset.symbol === "PINKY" ? "bankr" : "clanker"))
      .filter(row => row.provenance.some(source => query.sources.includes(source)))
      .filter(row => `${row.identity.address} ${row.name} ${row.symbol}`.toLowerCase().includes(query.search.toLowerCase())));
  });
  await page.route("**/api/assets?*", (route) => {
    const source = new URL(route.request().url()).searchParams.get("source");
    const listed = assets
      .filter((a) => (a.symbol === "PINKY" ? "bankr" : "clanker") === source)
      .map((a) => ({
        ...a,
        address: a.token,
        sources: [source],
        launchVenue: source,
        chainId: 8453,
        group: "graduate",
        category: "unknown",
        pool: null,
        nameKey: "",
        change: 0,
        capability: { inKind: "unknown", quote: "unknown" },
      }));
    return route.fulfill({
      json: {
        source,
        chainId: 8453,
        assets: listed,
        nextCursor: null,
        incomplete: false,
        observedAt: Date.now(),
        coverage: "Pinned fork identities",
      },
    });
  });
  await page.exposeFunction(
    "originalWallet",
    async ({ method, params = [] }: WalletRequest) => {
      if (method === "eth_accounts" || method === "eth_requestAccounts")
        return [current];
      if (method === "wallet_switchEthereumChain") return null;
      if (method === "eth_sendTransaction") {
        const tx = transactionEnvelope(params[0]);
        evidence.requests.push({ method, ...tx });
        if (guard) {
          assert.equal(
            getAddress(tx.to),
            manifest.settlementToken,
            "Wallet change must stop portfolio submission",
          );
          erc20.decodeFunctionData("approve", tx.data);
        }
        const hash = await rpc.send(method, params);
        if (guard) approvalHash = hash;
        return hash;
      }
      const value = await rpc.send(method, params);
      if (
        guard &&
        method === "eth_getTransactionReceipt" &&
        params[0] === approvalHash &&
        value?.status === "0x1" &&
        !switched
      ) {
        switched = true;
        current = second;
        await page.evaluate(
          (account) => window.originalChangeAccount(account),
          second,
        );
      }
      return value;
    },
  );
  await page.addInitScript(() => {
    const handlers = new Map();
    window.ethereum = {
      request: (args) => window.originalWallet(args),
      on: (event, fn) => {
        const a = handlers.get(event) || [];
        a.push(fn);
        handlers.set(event, a);
      },
      removeListener: (event, fn) =>
        handlers.set(
          event,
          (handlers.get(event) || []).filter((v: WalletListener) => v !== fn),
        ),
    };
    window.originalChangeAccount = (account) => {
      for (const fn of handlers.get("accountsChanged") || []) fn([account]);
    };
  });
  await page.goto(origin.href);
  await page.locator("[data-live-block]").waitFor();
  await expect(
    page.getByText("Separate assets. Shared momentum.", { exact: true }),
  ).toBeVisible();
  await expect(page.getByText("FUSION INDEX", { exact: true })).toHaveCount(0);
  await page.screenshot({ path: path.join(dir, "home.png"), fullPage: true });
  async function wizard(name: string, symbol: string) {
    await page
      .getByRole("button", { name: "Launch a market", exact: true })
      .first()
      .click();
    await page
      .locator("#launch-image")
      .setInputFiles(path.join(dir, "home.png"));
    await expect(page.locator('img[src^="data:image/"]').first()).toBeVisible();
    await page.locator("#fusion-create-name").fill(name);
    await page.locator("#fusion-create-symbol").fill(symbol);
    await page.getByRole("button", { name: "02 Vault", exact: true }).click();
    const picker = page.locator("#launch-assets");
    const search = picker.locator("input").first();
    await search.fill("NOICE");
    await picker.getByRole("row").filter({ hasText: "NOICE" }).click();
    await search.fill(assets[1].symbol);
    await picker.getByRole("row").filter({ hasText: assets[1].symbol }).click();
    await page
      .locator("#launch-weights")
      .getByRole("button", { name: "Spread 100%", exact: true })
      .click();
    if (process.env.INDEX_MIXED_BANKR === "1") {
      await page.getByLabel("PINKY %", { exact: true }).fill("0.01");
      await page.getByLabel("PINKY %", { exact: true }).press("Tab");
      await page.getByLabel("NOICE %", { exact: true }).fill("99.99");
      await page.getByLabel("NOICE %", { exact: true }).press("Tab");
    }
    await expect(page.getByRole("button", { name: /^03 / })).toBeEnabled();
    await page.getByRole("button", { name: /^03 / }).click();
    await page
      .locator("#fusion-create-budget")
      .fill(process.env.INDEX_CREATE_BUDGET || "5");
    await page.locator("#fusion-create-slippage").fill("1");
    for (const id of ["#fusion-create-nav", "#fusion-create-seed"])
      await expect(page.locator(id)).toHaveCount(0);
    await page.getByRole("button", { name: /^04 / }).click();
    await expect(
      page.getByText("100% to your wallet", { exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Launch portfolio", exact: true }),
    ).toBeEnabled();
    await expect(
      page.getByText("Reserve and creator share purchase", { exact: true }),
    ).toHaveCount(0);
  }
  const cash = new Contract(
    manifest.settlementToken,
    ["function balanceOf(address) view returns(uint256)"],
    rpc,
  );
  const beforeCash = await cash.balanceOf(original);
  await wizard("Original UI Portfolio", "ORIGUI");
  await page.screenshot({
    path: path.join(dir, "launch-review.png"),
    fullPage: true,
  });
  await page
    .getByRole("button", { name: "Launch portfolio", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "ORIGUI", exact: true }),
  ).toBeVisible();
  const createRequest = evidence.requests.find(
    (r) => getAddress(stringValue(r.to)) === manifest.contracts.factory,
  );
  assert(createRequest);
  const f = new Contract(
    manifest.contracts.factory,
    [
      "event PortfolioCreated(address indexed creator,address indexed vault,address indexed token,uint256 shares,uint256 spent)",
    ],
    rpc,
  );
  const events = await f.queryFilter(
    f.filters.PortfolioCreated(original),
    manifest.deploymentBlock,
  );
  const created = events.at(-1);
  assert(created);
  const v = new Contract(
    decodedEvent(created).args.vault,
    [
      "function constituents() view returns (address[])",
      "function metadataURI() view returns(string)",
      "function totalSupply() view returns(uint256)",
      "function balanceOf(address) view returns(uint256)",
    ],
    rpc,
  );
  const constituents = Array.from(await v.constituents(), getAddress).sort();
  assert.deepEqual(constituents, assets.map((a) => getAddress(a.token)).sort());
  const metadataURI = await v.metadataURI();
  assert(metadataURI.startsWith(new URL("/api/identity/", origin).href));
  const identity = await (await fetch(metadataURI)).json();
  assert.equal(
    identity.image,
    "data:image/png;base64," +
      (await readFile(path.join(dir, "home.png"))).toString("base64"),
  );
  evidence.metadata = { uri: metadataURI, imagePreserved: true };
  assert.equal(await v.balanceOf(original), await v.totalSupply());
  assert(
    decodedEvent(created).args.spent <=
      BigInt(process.env.INDEX_CREATE_BUDGET || "5") * 1000000n,
  );
  const afterCash = await cash.balanceOf(original);
  assert.equal(beforeCash - afterCash, decodedEvent(created).args.spent);
  const receipt = await rpc.send("eth_getTransactionReceipt", [
    created.transactionHash,
  ]);
  await writeFile(
    path.join(dir, "creation-receipt.json"),
    JSON.stringify(receipt, null, 2) + "\n",
  );
  evidence.creation = {
    walletBeforeUsdcRaw: String(beforeCash),
    walletAfterUsdcRaw: String(afterCash),
    refundUsdcRaw: String(
      BigInt(process.env.INDEX_CREATE_BUDGET || "5") * 1000000n -
        decodedEvent(created).args.spent,
    ),
    gasUsed: BigInt(receipt.gasUsed).toString(),
    vault: decodedEvent(created).args.vault,
    hash: created.transactionHash,
    shares: decodedEvent(created).args.shares.toString(),
    spentUsdcRaw: decodedEvent(created).args.spent.toString(),
    allSharesToCreator: true,
    constituents,
  };
  await page.screenshot({
    path: path.join(dir, "portfolio-detail.png"),
    fullPage: true,
  });
  await expect(
    page.getByRole("button", { name: "Deposit", exact: true }),
  ).toBeVisible();
  await page.getByLabel("Deposit USDC amount", { exact: true }).fill("1");
  await page.getByRole("button", { name: "Review quote", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Confirm deposit", exact: true }),
  ).toBeVisible();
  evidence.depositQuote = true;
  await page
    .getByRole("button", { name: "Markets", exact: true })
    .first()
    .click();
  await page.reload();
  await page.locator("[data-live-block]").waitFor();
  const row = page
    .locator("#markets")
    .getByRole("button", { name: /^Buy ORIGUI ·/ })
    .locator("xpath=ancestor::li");
  const logo = row.locator("img");
  await expect(logo).toBeVisible();
  await expect
    .poll(() =>
      logo.evaluate(
        (img) =>
          img instanceof HTMLImageElement &&
          img.complete &&
          img.naturalWidth > 0,
      ),
    )
    .toBe(true);
  assert.equal(await logo.getAttribute("src"), identity.image);
  await page.screenshot({
    path: path.join(dir, "image-reload.png"),
    fullPage: true,
  });
  evidence.metadata.reloadPixels = true;
  if (process.env.INDEX_FULL_LIFECYCLE === "1") {
    const fixture = path.join(dir, "created-fixture.json");
    await writeFile(
      fixture,
      JSON.stringify({
        vault: decodedEvent(created).args.vault,
        symbol: "ORIGUI",
        factory: manifest.contracts.factory,
      }),
    );
    await new Promise<void>((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [path.join(root, "tests/archive/index-quick-buy.browser.mjs")],
        {
          stdio: "inherit",
          env: {
            ...process.env,
            INDEX_DEMO_PATH: fixture,
            EVIDENCE_DIR: path.join(dir, "row-lifecycle"),
          },
        },
      );
      child.on("error", reject);
      child.on("exit", (code) =>
        code === 0 ? resolve() : reject(Error("Row lifecycle failed: " + code)),
      );
    });
    evidence.rowLifecycle = true;
  }
  guard = true;
  await wizard("Wallet Guard Portfolio", "GUARD");
  const before = evidence.requests.length;
  await page
    .getByRole("button", { name: "Launch portfolio", exact: true })
    .click();
  await expect.poll(() => switched).toBe(true);
  await page.waitForTimeout(1000);
  assert.equal(
    evidence.requests.length,
    before + 1,
    "Only approval before wallet changed",
  );
  evidence.walletChange = { approvalHash, stoppedAfterApproval: true };
  assert.deepEqual(evidence.pageErrors, []);
  evidence.status = "passed";
} catch (error) {
  evidence.error =
    (error && typeof error === "object" && "stack" in error
      ? error.stack
      : undefined) || String(error);
  if (page) {
    evidence.body = await page.locator("body").innerText();
    await page.screenshot({
      path: path.join(dir, "failure.png"),
      fullPage: true,
    });
  }
  throw error;
} finally {
  await browser.close();
  if (snapshot) assert.equal(await rpc.send("evm_revert", [snapshot]), true);
  await writeFile(
    path.join(dir, "browser.json"),
    JSON.stringify(evidence, null, 2) + "\n",
  );
  rpc.destroy();
}

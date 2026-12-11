#!/usr/bin/env node
import { emptyCatalogSnapshot } from "../helpers/catalog-snapshot.mts";
import { browserPage } from "../helpers/browser-runtime.cts";
import { arrayValue } from "../helpers/assert-values.cts";
import type {
  WalletListener,
  WalletRequest,
} from "../helpers/browser-globals.js";
("use strict");
import { emptyCatalogPage } from "../fork/cases/catalog-fixture.cts";
// A bounded local-only browser integration. Uses unlocked local Hardhat test accounts.
// Native launchpad pricing/rewards are fixtures; no mainnet RPC, keys or funds are used.
import assert = require("node:assert/strict");
import fs = require("node:fs");
import os = require("node:os");
import path = require("node:path");
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { setTimeout as delay } from "node:timers/promises";
import { chromium, expect, type Browser, type Page } from "@playwright/test";
import { FunctionFragment, Interface } from "ethers";
import { ChildProcess } from "child_process";
const frontend = path.resolve(__dirname, "../../frontend");
const contracts = path.resolve(
  process.env.FUSION_CONTRACTS_DIR || path.join(frontend, "..", "contracts"),
);
const contractRequire = createRequire(path.join(contracts, "package.json"));
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "fusion-browser-"));
const manifestFile = path.join(scratch, "manifest.json");
const configFile = path.join(frontend, "config", "deployment.json");
const previous = fs.existsSync(configFile)
  ? fs.readFileSync(configFile)
  : undefined;
const RPC = "http://127.0.0.1:8545",
  ORIGIN = "http://127.0.0.1:3097";
const children: ChildProcess[] = [];
let browser: Browser | undefined;
let page: Page | undefined;
const diagnostics: Array<{
  type: string;
  message?: string;
  url?: string;
  failure?: { errorText: string } | null;
  status?: number;
}> = [];
let serial = 0;
function start(
  command: string,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv | undefined,
  logName: string,
) {
  const fd = fs.openSync(path.join(scratch, logName), "w");
  const child = spawn(command, args, {
    cwd,
    env: { ...process.env, ...env },
    stdio: ["ignore", fd, fd],
  });
  fs.closeSync(fd);
  children.push(child);
  return child;
}
async function rpc(method: string, params: unknown[] = []) {
  const response = await fetch(RPC, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++serial, method, params }),
  });
  const result = await response.json();
  if (result.error) throw new Error(result.error.message);
  return result.result;
}
async function until(fn: () => unknown | Promise<unknown>, ms = 60000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try {
      if (await fn()) return;
    } catch (error) {
      last = error;
    }
    await delay(250);
  }
  throw last || new Error("Local service did not become ready");
}
async function ended(child: ChildProcess) {
  await new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code: number) =>
      code === 0
        ? resolve()
        : reject(
            new Error(`Test process failed (${code}); logs in ${scratch}`),
          ),
    );
  });
}
async function main() {
  assert.equal(
    process.env.BASE_RPC_URL,
    undefined,
    "Unset BASE_RPC_URL: browser tests start their own local node",
  );
  const executable =
    process.env.CHROMIUM_EXECUTABLE || chromium.executablePath();
  assert(
    fs.existsSync(executable),
    "Install the Playwright Chromium browser or set CHROMIUM_EXECUTABLE to an installed browser binary before this test",
  );
  try {
    await rpc("eth_chainId");
    throw new Error(
      "Port 8545 is already in use. Stop that local node before this isolated test.",
    );
  } catch (error) {
    if (
      /already in use/.test(
        error instanceof Error ? error.message : String(error),
      )
    )
      throw error;
  }
  try {
    await fetch(ORIGIN, { signal: AbortSignal.timeout(1000) });
    throw new Error(
      "Port 3097 is already in use. Stop that server before this isolated test.",
    );
  } catch (error) {
    if (
      /already in use/.test(
        error instanceof Error ? error.message : String(error),
      )
    )
      throw error;
  }
  start(
    process.execPath,
    [
      contractRequire.resolve("hardhat/internal/cli/cli"),
      "node",
      "--hostname",
      "127.0.0.1",
    ],
    contracts,
    { HARDHAT_NETWORK: "hardhat" },
    "chain.log",
  );
  await until(async () => (await rpc("eth_chainId")) === "0x7a69");
  const fixture = start(
    process.execPath,
    [path.join(frontend, "../tests/integration/live-engine.integration.cts")],
    frontend,
    {
      HARDHAT_NETWORK: "localhost",
      FUSION_CONTRACTS_DIR: contracts,
      LIVE_TEST_MANIFEST: manifestFile,
    },
    "fixture.log",
  );
  await ended(fixture);
  const manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8"));
  fs.writeFileSync(configFile, JSON.stringify(manifest, null, 2));
  const user = manifest.testAccounts.user,
    other = manifest.testAccounts.owner;
  const erc20 = new Interface([
    "function approve(address,uint256) returns(bool)",
    "function balanceOf(address) view returns(uint256)",
  ]);
  const vaultAbi = new Interface([
    "function token() view returns(address)",
    "function constituents() view returns(address[])",
  ]);
  async function vaultRead(method: string | FunctionFragment) {
    const data = vaultAbi.encodeFunctionData(method);
    return vaultAbi.decodeFunctionResult(
      method,
      await rpc("eth_call", [
        { to: manifest.testMarkets.firstVault, data },
        "latest",
      ]),
    )[0];
  }
  const token = await vaultRead("token");
  for (const asset of new Set([
    manifest.settlementToken,
    ...(await vaultRead("constituents")),
  ])) {
    await rpc("eth_sendTransaction", [
      {
        from: user,
        to: asset,
        data: erc20.encodeFunctionData("approve", [
          manifest.testMarkets.firstVault,
          0n,
        ]),
      },
    ]);
  }
  const balance = async () =>
    erc20.decodeFunctionResult(
      "balanceOf",
      await rpc("eth_call", [
        { to: token, data: erc20.encodeFunctionData("balanceOf", [user]) },
        "latest",
      ]),
    )[0];
  const before = await balance();
  start(
    process.execPath,
    [
      createRequire(path.join(frontend, "package.json")).resolve(
        "next/dist/bin/next",
      ),
      "start",
      "--hostname",
      "127.0.0.1",
      "--port",
      "3097",
    ],
    frontend,
    {
      BASE_RPC_URL: RPC,
      PUBLIC_APP_ORIGIN: ORIGIN,
      PINATA_JWT: "",
      NEXT_TELEMETRY_DISABLED: "1",
    },
    "frontend.log",
  );
  await until(async () => (await fetch(`${ORIGIN}/api/config`)).ok);
  const response = await fetch(`${ORIGIN}/api/config`);
  const config = await response.json();
  assert.equal(config.configured, true);
  assert.equal(config.manifest.chainId, 31337);
  assert.equal(JSON.stringify(config).includes("BASE_RPC_URL"), false);
  const allowed = await fetch(`${ORIGIN}/api/rpc`, {
    method: "POST",
    headers: { "content-type": "application/json", Origin: ORIGIN },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "eth_chainId",
      params: [],
    }),
  });
  assert.equal(
    allowed.status,
    200,
    "same-origin browser RPC reads must be accepted using the external host",
  );
  assert.equal((await allowed.json()).result, "0x7a69");
  const rejected = await fetch(`${ORIGIN}/api/rpc`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "eth_sendTransaction",
      params: [{}],
    }),
  });
  assert.equal(
    rejected.status,
    400,
    "read proxy must reject transaction writes",
  );
  browser = await chromium.launch({
    headless: true,
    executablePath: executable,
    args: ["--no-sandbox"],
  });
  page = await browserPage(
    browser.newPage({ viewport: { width: 1440, height: 1000 } }),
  );
  page.setDefaultTimeout(30000);
  const errors: unknown = [];
  page.on("pageerror", (e: { message: unknown }) =>
    arrayValue(errors).push(e.message),
  );
  page.on("pageerror", (error) =>
    diagnostics.push({ type: "pageerror", message: error.message }),
  );
  page.on("console", (message) => {
    if (message.type() === "error")
      diagnostics.push({ type: "console", message: message.text() });
  });
  page.on("requestfailed", (request) =>
    diagnostics.push({
      type: "requestfailed",
      url: request.url(),
      failure: request.failure(),
    }),
  );
  page.on("response", (response) => {
    if (response.status() >= 400)
      diagnostics.push({
        type: "response",
        url: response.url(),
        status: response.status(),
      });
  });
  await page.exposeFunction(
    "__localRpc",
    async (method: string, params: never[] | undefined) => rpc(method, params),
  );
  await page.addInitScript(
    ({ user, other }) => {
      let account = user,
        chain = "0x7a69",
        connected = false;
      const listeners: Record<string, WalletListener[]> = {};
      window.ethereum = {
        request: async ({ method, params = [] }: WalletRequest) => {
          if (method === "eth_requestAccounts") {
            connected = true;
            return [account];
          }
          if (method === "eth_accounts") return connected ? [account] : [];
          if (method === "eth_chainId") return chain;
          if (method === "wallet_switchEthereumChain") {
            const target = params[0] as { chainId: string };
            chain = target.chainId;
            (listeners.chainChanged || []).forEach((f) => f(chain));
            return null;
          }
          return window.__localRpc(method, params);
        },
        on: (event, fn) => {
          (listeners[event] ||= []).push(fn);
        },
        removeListener: (event, fn) => {
          listeners[event] = (listeners[event] || []).filter(
            (f: WalletListener) => f !== fn,
          );
        },
      };
      window.__switchTestAccount = () => {
        account = other;
        connected = true;
        (listeners.accountsChanged || []).forEach((f) => f([account]));
      };
      window.__switchTestChain = () => {
        chain = "0x1";
        (listeners.chainChanged || []).forEach((f) => f(chain));
      };
    },
    { user, other },
  );
  await page.route("**/api/assets?**", emptyCatalogPage);
  await page.route("**/api/v1/assets?*", emptyCatalogSnapshot);
  await page.goto(ORIGIN);
  const button = (name: string) =>
    page!.getByRole("button", { name, exact: true }).first();
  const draft = page.locator("#fusion-create-name");
  await page.locator("[data-live-block]").first().waitFor();
  await button("Connect wallet").click();
  await page
    .getByRole("button", { name: /My holdings/i })
    .first()
    .click();
  await page.getByText(/No transactions recorded for this wallet/).waitFor();
  await button("All").click();
  await button("Open LIVE").click();
  await page.getByText("Your shares", { exact: true }).waitFor();
  await page
    .getByText("Basket, pool and revenue actions", { exact: true })
    .click();
  const panel = page
    .locator("section")
    .filter({
      has: page.getByRole("heading", { name: "Basket and pool", exact: true }),
    })
    .last();
  await panel.getByLabel("Basket or pool action").selectOption("depositInKind");
  await panel.getByLabel(/Shares to mint/).fill("1");
  await panel.getByRole("button", { name: "Prepare review" }).click();
  await panel.getByRole("button", { name: "Approve bounded amounts" }).click();
  const confirm = panel.getByRole("button", { name: "Confirm transaction" });
  await expect(confirm).toBeEnabled({ timeout: 30000 });
  assert.equal(await balance(), before, "approval alone cannot issue shares");
  await confirm.click();
  await panel.getByText(/Transaction confirmed in block/).waitFor();
  assert.equal(
    await balance(),
    before + 10n ** 18n,
    "the confirmed deposit must issue one share",
  );
  await page.reload();
  await button("Connect wallet").click();
  await page
    .getByRole("button", { name: /My holdings/i })
    .first()
    .click();
  await page
    .getByText(/depositInKind.*confirmed/i)
    .first()
    .waitFor();
  await button("Launch a market").click();
  await draft.fill("Browser draft");
  await page.locator("#fusion-create-symbol").fill("BDRAFT");
  await page.reload();
  await button("Connect wallet").click();
  await button("Launch a market").click();
  await expect(draft).toHaveValue("Browser draft");
  await page.evaluate(() => window.__switchTestAccount());
  await button("Launch a market").click();
  await expect(draft).toHaveValue("");
  await page.evaluate(() => window.__switchTestChain());
  await button("Markets").click();
  await page
    .getByRole("button", { name: /My holdings/i })
    .first()
    .click();
  await button("Switch network").waitFor();
  await expect(
    page.getByRole("button", { name: "Launch portfolio", exact: true }),
  ).toHaveCount(0);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(ORIGIN);
  await expect(
    page.getByRole("heading", { name: /Community markets/ }),
  ).toBeVisible();
  assert(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth + 1,
    ),
    "mobile layout should fit",
  );
  if (process.env.LIVE_BROWSER_SCREENSHOT)
    await page.screenshot({
      path: process.env.LIVE_BROWSER_SCREENSHOT,
      fullPage: true,
    });
  assert.deepEqual(
    errors,
    [],
    "browser must not throw uncaught rendering errors",
  );
  console.log(
    `PASS ${manifest.venue} browser: real local wallet/RPC, bounded approval→fresh preview→actual issuance, receipts/activity, saved launch draft, account/chain invalidation, mobile layout, read-only RPC endpoint.`,
  );
}
main()
  .catch(async (error) => {
    if (page && !page.isClosed()) {
      try {
        fs.writeFileSync(
          path.join(scratch, "browser-state.json"),
          JSON.stringify(
            {
              url: page.url(),
              body: await page.locator("body").innerText(),
              diagnostics,
            },
            null,
            2,
          ),
        );
        await page.screenshot({
          path: path.join(scratch, "failure.png"),
          fullPage: true,
        });
      } catch {
        /* Preserve the original test failure if the browser has already exited. */
      }
    }
    console.error(error);
    console.error(`Local test logs: ${scratch}`);
    process.exitCode = 1;
  })
  .finally(async () => {
    if (browser) await browser.close();
    for (const child of children.reverse())
      if (child.exitCode === null) child.kill("SIGTERM");
    if (previous) fs.writeFileSync(configFile, previous);
    else fs.rmSync(configFile, { force: true });
  });

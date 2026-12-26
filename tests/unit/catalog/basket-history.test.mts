import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { Interface, toBeHex, type Filter } from "ethers";
import { assetRowSchema, nestedCatalogResponseSchema, some, type AssetRow, type BasketHistory } from "@fusion/catalog-contracts";
import { accountTrades, type TradeLog } from "../../../backend/src/assets/basketTrades.ts";
import { collectHistory, projectBasketHistory } from "../../../backend/src/assets/basketHistory.ts";
import { createConfiguredCollection } from "../../../backend/src/assets/configured.ts";
import { createFusionReader, projectFusion, type FusionCollection } from "../../../backend/src/assets/fusion.ts";
import { createNestedCatalogService } from "../../../backend/src/assets/nestedCatalog.ts";
import { integer, valueVault } from "../../../backend/src/assets/spotBacking.ts";
import { INDEX_FACTORY_ABI, INDEX_VAULT_ABI } from "../../../packages/fusion-read/src/indexAbi.ts";
import { backendSettings, basePin } from "../../helpers/backend-settings.mts";
import { recordedLog, silentLogger } from "../../helpers/log.mts";
import { serveFork } from "./fixtures/fork.mts";
import { vaultFixture } from "./fixtures/vault.mts";

const abi = new Interface([...INDEX_FACTORY_ABI,...INDEX_VAULT_ABI,
  "event CashReinvested(address indexed operator,uint256 proportionalShares,uint256 spentQuote,uint256[] amounts)"]);
const [factory,parent,child,buyer] = [1,2,3,4].map(x=>toBeHex(x,20));
const now = 1800000000, day = 86400;
const header = (number:number, salt=0) => ({ number, hash:toBeHex(number+salt,32),
  timestamp:number === 1 ? now - 365*day : now + (number-2)*day });
const shares = (n:number) => BigInt(n)*10n**18n;
const quote = (n:number) => BigInt(n)*1000000n;
function event(height:number,index:number,address:string,name:string,holder:string,amount:number,supply=100): TradeLog {
  const fragment = abi.getEvent(name);
  assert.ok(fragment);
  const args = name === "PortfolioCreated" ? [buyer,holder,holder,shares(supply),quote(amount)]
    : [holder,shares(supply),quote(amount),[1]];
  return { ...abi.encodeEventLog(fragment,args),address,index,removed:false,blockNumber:height,
    blockHash:header(height).hash,transactionHash:toBeHex(height+100,32) };
}
const seed = [event(1,0,child,"Deposited",buyer,2),event(1,1,factory,"PortfolioCreated",child,2)];
const buy = [event(2,0,child,"Deposited",parent,40),event(2,1,parent,"Deposited",buyer,100),
  event(2,2,factory,"PortfolioCreated",parent,100)];
const sell = [event(3,0,child,"Redeemed",parent,20),event(3,1,parent,"Redeemed",buyer,60)];
const times = new Map([[1,(now-365*day)*1000],[2,now*1000],[3,(now+1)*1000]]);
function totals(events:TradeLog[]) {
  const ledger = accountTrades([...seed,...events],new Set([factory]),times,(now+1)*1000);
  assert.equal(ledger.kind,"ok");
  return ledger.value;
}
test("purchases after refunds, net sales and factory seed records count once across replays",()=>{
  const first = totals(buy);
  assert.equal(first.platform,quote(100));
  assert.equal(first.baskets.get(child)?.nested,quote(40));
  const second = totals([...buy,...sell,...sell,...buy]);
  assert.equal(second.platform,quote(160));
  assert.equal(second.baskets.get(parent)?.direct,quote(160));
  assert.equal(second.baskets.get(child)?.nested,quote(60));
});
test("separate same-transaction fills, direct trading, unrelated emitters and cash reinvestment",()=>{
  const result = totals([...buy,event(3,0,child,"Deposited",buyer,8),event(3,1,child,"Deposited",buyer,8),
    event(3,2,child,"Deposited",parent,5),event(3,3,parent,"CashReinvested",buyer,7),
    event(3,4,buyer,"Deposited",buyer,50)]);
  assert.equal(result.platform,quote(116));
  assert.deepEqual(result.baskets.get(child),{direct:quote(16),nested:quote(40),internal:quote(5)});
  assert.equal(accountTrades([...seed,...buy,sell[0]],new Set([factory]),times,(now+1)*1000).kind,"error");
});

test("a factory or basket log that doesn't decode makes the trade history invalid, not an exception",()=>{
  const [creation,deposit] = [seed[1],seed[0]], dirty = "0x" + "ff".repeat(32);
  for (const logs of [[deposit,{ ...creation,data:"0x" }],[deposit,{ ...creation,topics:[creation.topics[0],dirty,dirty,dirty] }],
    [{ ...deposit,data:"0x12" },creation],[{ ...deposit,topics:[deposit.topics[0],dirty] },creation]])
    assert.deepEqual(accountTrades(logs,new Set([factory]),times,(now+1)*1000),
      {kind:"error",error:{code:"INVALID_TRADE_HISTORY"}});
});

function snapshot(height:number,total:number,supply:number,salt=0,priced=true):FusionCollection {
  const block = header(height,salt), ref = { number:String(height),hash:block.hash };
  const leaf = { address:child,name:"Child",depth:0,legs:1,supply:shares(100),
    positions:[{ kind:"token" as const,address:buyer,quantity:1n,value:priced ? integer(quote(total-10)) : undefined }] };
  const vault = { address:parent,name:"Parent",depth:1,legs:1,supply:shares(supply),
    positions:[{ kind:"child" as const,address:child,quantity:shares(100) },
      { kind:"cash" as const,address:factory,quantity:quote(10),value:integer(quote(10)) }] };
  const valuation = valueVault(vault,new Map([[child,leaf]]),ref);
  const execution = { kind:"source-chain" as const }, fetchedAtMs = block.timestamp*1000;
  const row = projectFusion({...vault,symbol:"P",creator:buyer,block,execution,fetchedAtMs,deploymentId:factory,
    backing:{precise:valuation.total,amount:quote(total),valued:valuation.valued,total:2}});
  assert.equal(row.extension.kind,"fusion");
  row.extension.factory = factory;
  row.extension.basket = valuation.basket;
  return { execution,fetchedAtMs,rows:[row],checkpoint:block,enumeration:"complete",valuations:new Map([[parent,valuation.total]]) };
}
function fixture(t:{after:(cb:()=>void)=>void}) {
  const dir = mkdtempSync(join(tmpdir(),"basket-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const ranges:number[][] = [];
  async function observe(snapshot:FusionCollection,instance="first",salt=0,fail=false) {
    const data = await collectHistory(snapshot,{
      block:async h=>header(h,h===4?salt:0),
      logs:async (from,to)=>{
        ranges.push([from,to]);
        return fail ? null : [...seed,...buy,...(salt ? [] : sell.map(l=>({...l,blockNumber:4,blockHash:header(4).hash})))]
          .filter(l=>l.blockNumber>=from && l.blockNumber<=to);
      },
    },{ file:join(dir,"history.sqlite"),instance,factories:[factory],start:1,logger:silentLogger });
    const row = assetRowSchema.parse(data.rows[0]);
    assert.equal(row.extension.kind,"fusion");
    return { row, history:row.extension.history,volume:data.platformVolume24hUsdc };
  }
  return { observe,ranges };
}
function amount(o?:BasketHistory["sinceLaunch"] | BasketHistory["return7d"]) {
  return o?.status === "available" ? o.value.amount : undefined;
}
test("funded launch, proportional issuance, child appreciation, withdrawal, missing price and close",async t=>{
  const { observe } = fixture(t);
  assert.equal(amount((await observe(snapshot(2,1000,100))).history?.sinceLaunch),undefined);
  assert.equal(amount((await observe(snapshot(3,1500,150))).history?.sinceLaunch),"0.0");
  const day2 = await observe(snapshot(4,1575,150));
  assert.equal(amount(day2.row.returns["24h"]),"5.0");
  assert.equal(amount(day2.history?.sinceLaunch),"5.0");
  assert.equal(amount(day2.history?.return7d),undefined);
  assert.deepEqual(day2.history?.points.map(p=>p.navPerShareUsdc),["10.0","10.0","10.5"]);
  assert.equal(day2.history?.points[0].atMs,now*1000);
  assert.equal(amount((await observe(snapshot(5,1050,100))).row.returns["24h"]),"0.0");
  assert.equal(amount((await observe(snapshot(6,1050,100,0,false))).history?.sinceLaunch),undefined);
  assert.equal(amount((await observe(snapshot(7,10,0))).history?.sinceLaunch),undefined);
  assert.equal(amount((await observe(snapshot(9,1050,100))).history?.return7d),"5.0");
});
test("checkpoint resume, reorg replay, quiet versus incomplete scan and instance isolation",async t=>{
  const { observe,ranges } = fixture(t);
  await observe(snapshot(2,1000,100));
  const gap = await observe(snapshot(4,1575,150));
  assert.equal(amount(gap.row.returns["24h"]),undefined);
  assert.equal(gap.volume,"60.0");
  const replacement = await observe(snapshot(4,1500,150,10),"first",10);
  assert.equal(replacement.volume,"0.0");
  assert.equal(amount(replacement.history?.sinceLaunch),"0.0");
  assert.deepEqual(ranges,[[1,2],[3,4],[3,4]]);
  const fork = await observe(snapshot(4,1500,150),"second");
  assert.equal(amount(fork.history?.sinceLaunch),undefined);
  assert.equal((await observe(snapshot(5,1500,150),"second",0,true)).volume,undefined);
});

test("reading the same block again scans no logs, keeps a known price and fills in a missing one", async t => {
  const { observe, ranges } = fixture(t);
  const prices = async (instance: string, priced: boolean) =>
    (await observe(snapshot(2, 1000, 100, 0, priced), instance)).history?.points.map(p => p.navPerShareUsdc);
  assert.deepEqual(await prices("first", true), ["10.0"]);
  assert.deepEqual(await prices("first", false), ["10.0"]);
  assert.deepEqual(await prices("second", false), []);
  assert.deepEqual(await prices("second", true), ["10.0"]);
  assert.deepEqual(ranges, [[1, 2], [1, 2]]);
});

test("a history database or source that fails leaves the collection as it was and logs the cause", async t => {
  const dir = mkdtempSync(join(tmpdir(), "basket-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const broken = join(dir, "broken.sqlite");
  writeFileSync(broken, "not a database ".repeat(100));
  const { logger, lines } = recordedLog();
  const scope = { instance: "first", factories: [factory], start: 1, logger };
  const source = { block: async (height: number) => header(height), logs: async (): Promise<unknown> => [] };
  const collection = snapshot(2, 1000, 100);
  assert.equal(await collectHistory(collection, source, { ...scope, file: broken }), collection);
  const offline = { ...source, logs: async () => { throw new Error("connection lost"); } };
  assert.equal(await collectHistory(collection, offline, { ...scope, file: join(dir, "history.sqlite") }), collection);
  assert.deepEqual(lines.map(({ level, event, error }) => {
    assert.ok(error && typeof error === "object" && "message" in error);
    return [level, event, error.message];
  }), [["warn", "catalog.history.failed", "file is not a database"], ["warn", "catalog.history.failed", "connection lost"]]);
});

const volumes = (rows: AssetRow[]) => new Map(rows.map(({ identity, extension }) => {
  assert(extension.kind === "fusion");
  return [identity.address, extension.history?.volume24h];
}));
const launchVolume = some({ directUsdc: "1.0", nestedUsdc: "0.0", internalUsdc: "0.0" });

for (const version of [5, 6] as const)
test(`V${version} markets page and registry report the active deployment's volume, while an earlier factory keeps no history`, async t => {
  const { manifest, provider, child, parent, oldFactory, oldShare } = vaultFixture(version);
  const dir = mkdtempSync(join(tmpdir(), "basket-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "deployment.json");
  writeFileSync(file, JSON.stringify(manifest));
  // Only version 6 needs the preset to use another port than its own.
  const preset = version === 6 && { DEMO_INDEXED_PRESET: "1" as const, FUSION_BASE_FORK_FILE: "/demo/fork.json" };
  const config = backendSettings({ RPC_URL: await serveFork(t, provider), FUSION_DEPLOYMENT_FILE: file,
    FUSION_HISTORY_FILE: join(dir, "history.sqlite"), ...preset });
  const factory = manifest.contracts.factory;
  const all = new Map([child, parent, oldShare].map(address => [address, launchVolume]));

  const { logger, lines } = recordedLog();
  const page = await createNestedCatalogService(config, basePin, logger)({ kind: "markets", factory, draftKey: "fixture",
    selected: [], search: "", composition: "all", offset: 0, limit: 10 });
  assert.equal(page.status, 200, JSON.stringify(lines));
  const markets = nestedCatalogResponseSchema.parse(page.body);
  assert.equal(markets.platformVolume24hUsdc, "3.0");
  assert.deepEqual(volumes(markets.rows), all);

  // The registry answers first and values its baskets in the background, so read again once its cache has expired.
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  async function valued(deploymentId: string) {
    const read = createConfiguredCollection(config, basePin, silentLogger);
    for (let i = 0; i < 40; i++) {
      const result = await read({ scope: { chainId: 8453, deploymentId }, sources: ["fusion"] });
      assert(result.kind === "ok");
      const { rows } = result.value;
      if (rows.every(row => row.extension.kind === "fusion" && row.extension.backing.status === "available")) return volumes(rows);
      await setTimeout(25);
      t.mock.timers.tick(6000);
    }
    assert.fail("The registry never valued its baskets");
  }
  assert.deepEqual(await valued(factory.toLowerCase()), all);
  assert.deepEqual(await valued(oldFactory), new Map([[oldShare, undefined]]));
});

test("a fork that isn't the deployment's own, or that is replaced during the scan, adds no history", async t => {
  const { manifest, provider, state } = vaultFixture(5);
  const dir = mkdtempSync(join(tmpdir(), "basket-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const read = await createFusionReader(manifest, provider, { pin: basePin, logger: silentLogger })(undefined, "metrics");
  assert(read.kind === "ok");
  const project = (instance: string, file: string) => projectBasketHistory(read.value, { ...manifest, instance }, provider,
    { file: join(dir, file), logger: silentLogger });
  const own = state.instance, other = toBeHex(601, 32);
  assert.equal((await project(own, "own.sqlite")).platformVolume24hUsdc, "3.0");
  assert.equal(await project(other, "other.sqlite"), read.value);
  const getLogs = provider.getLogs.bind(provider);
  t.mock.method(provider, "getLogs", (filter: Filter) => {
    state.instance = other;
    return getLogs(filter);
  });
  assert.equal(await project(own, "replaced.sqlite"), read.value);
});

test("restoring a fork with a clock behind its canonical event blocks cannot produce a quiet window",()=>{
  assert.deepEqual(accountTrades([...seed,...buy],new Set([factory]),times,now*1000-1),
    {kind:"error",error:{code:"CLOCK_REGRESSION"}});
});

test("a slower registry refresh cannot erase a newer Markets checkpoint", async t => {
  const { readWindows } = await import("../../../backend/src/assets/basketJournal.ts");
  const dir = mkdtempSync(join(tmpdir(), "fusion-race-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "history.sqlite");
  const source = { block: async (n: number) => header(n), logs: async () => [] };
  const scan = { file, key: "scope", start: 1, sampled: [] };
  const slow = await readWindows({
    ...source,
    logs: async () => {
      const fresh = await readWindows(source, { ...scan, head: header(3) });
      assert.equal(fresh.kind, "ok");
      return [];
    },
  }, { ...scan, head: header(2) });
  assert.deepEqual(slow, { kind: "error", error: { code: "HEAD_CHANGED" } });
  const resumed = await readWindows({ ...source, logs: async () => null }, { ...scan, head: header(3) });
  assert.equal(resumed.kind, "ok");
});

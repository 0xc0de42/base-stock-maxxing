import assert from "node:assert/strict";
import test from "node:test";
import { matchesPortfolioScope, parseFusionRoute, portfolioPath } from "../../../frontend/src/fusion/shell/navigation.js";

const token = "0x0123456789aBCDef0123456789ABCDEF01234567";
const index = { chainId: 31337, factory: "0x11111111111111111111111111111111111111AA" } as const;
const native = { chainId: 31337, factory: "0x22222222222222222222222222222222222222BB" } as const;
const deployments = [index, native].map(({ chainId, factory }) => ({ chainId, contracts: { factory } }));
const parse = (path: string) => parseFusionRoute(new URL(path, "https://fixture.test"), deployments);

test("direct links restore Discover, Launch or one share without a wallet or a transaction", () => {
  assert.equal(parse("/").kind, "discover");
  assert.equal(parse("/launch").kind, "launch");
  const route = parse(`/portfolio/${token}`);
  assert.equal(route.kind, "portfolio");
  assert.equal(route.token, token.toLowerCase());
  assert.equal(route.scope.kind, "none");
  assert.equal(portfolioPath(route.token), `/portfolio/${token.toLowerCase()}`);
});

test("a verified portfolio URL preserves its execution chain and refuses a different configured owner", () => {
  const link = portfolioPath(token, index);
  assert.equal(link, `/portfolio/${token.toLowerCase()}?chainId=31337&factory=${index.factory.toLowerCase()}`);
  const route = parse(link);
  assert.equal(route.kind, "portfolio");
  assert.equal(matchesPortfolioScope(route, index), true);
  assert.equal(matchesPortfolioScope(route, native), false);
  assert.equal(matchesPortfolioScope(route, { ...index, chainId: 8453 }), false);
  assert.equal(parseFusionRoute(new URL(link, "https://fixture.test"), deployments.slice(1)).kind, "invalid");
});

test("malformed or ambiguous links never supply a portfolio read target", () => {
  assert.deepEqual(parse("/portfolio/not-an-address"), { kind: "invalid", reason: "address" });
  assert.deepEqual(parse(`/portfolio/${token}?chainId=999&factory=${index.factory}`), { kind: "invalid", reason: "scope" });
  for (const path of ["/portfolio", "/portfolio/0xdead", "/portfolio/0x" + "0".repeat(40),
    `/portfolio/${token}/extra`, `/portfolio/${token}%2F`, `/portfolio/${token}?chainId=31337`,
    `/portfolio/${token}?factory=${index.factory}`, `/portfolio/${token}?chainId=8453&factory=${index.factory}`,
    portfolioPath(token, index) + "&chainId=31337", portfolioPath(token, index) + "&factory=" + native.factory,
  ]) assert.equal(parse(path).kind, "invalid", path);
});

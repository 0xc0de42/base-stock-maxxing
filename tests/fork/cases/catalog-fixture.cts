// Isolate external catalog calls while preserving the per-source response contract.
function emptyCatalogPage(route: import("@playwright/test").Route) {
  const source = new URL(route.request().url()).searchParams.get("source");
  return route.fulfill({
    json: {
      source,
      chainId: 8453,
      assets: [],
      nextCursor: null,
      incomplete: false,
      observedAt: Date.now(),
      coverage: "Empty QA catalog",
    },
  });
}

export { emptyCatalogPage };

import type { Page } from "@playwright/test";

// tsx/esbuild preserves nested function names with __name. Playwright serializes
// evaluate/addInitScript callbacks without their Node closure, so install that
// small runtime dependency in both the current document and future navigations.
// Keep this as source text: compiling a callback here would recreate the problem.
const functionNames = `Object.defineProperty(globalThis, '__name', {
  configurable: true,
  value: (fn, name) => Object.defineProperty(fn, 'name', { value: name, configurable: true })
});`;
export async function browserPage(pending: Promise<Page>): Promise<Page> {
  const page = await pending;
  await page.addInitScript(functionNames);
  await page.evaluate(functionNames);
  return page;
}

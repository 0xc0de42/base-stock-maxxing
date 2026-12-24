/** Pure model of which changed files call for a new demo batch on staging. Everything else keeps the existing portfolios. */

const under = (...prefixes: readonly string[]) => (file: string) => prefixes.some(prefix => file.startsWith(prefix));
const exactly = (...files: readonly string[]) => (file: string) => files.includes(file);

/**
 * Contracts, the demo code, and the data that decides what a batch mints. The paths follow the three bundles
 * docker/Dockerfile builds for the job and the files it loads at run time. Backend, UI and shared read code
 * that the bundles also import does not count: it changes the application, not the portfolios.
 */
const RULES: readonly ((file: string) => boolean)[] = [
  under("contracts/", "scripts/contracts/"),
  under("scripts/demo/"),
  // The original portfolios' definitions, kept beside the frontend client that launches them.
  exactly("frontend/src/fusion/live/demoPopulation.ts", "frontend/src/fusion/live/demoConfiguration.ts",
    "frontend/src/fusion/live/demoExecution.ts"),
  // The job never imports the approved launches, but the backend registers a curated token's route only once it is indexed.
  exactly("backend/src/catalog/approvedLaunches.json", "backend/src/catalog/cstockPools.json",
    "frontend/config/base-usdt-route.json", "frontend/config/demo-images.json"),
];

/** The changed files that call for a new batch; an empty result means none is needed. */
export function batchChanges(files: readonly string[]): string[] {
  return files.filter(file => RULES.some(matches => matches(file)));
}

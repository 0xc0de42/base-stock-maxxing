> Archived historical record; commands and local evidence paths describe that
> session, not current entrypoints. See [documentation](../../README.md) and
> [open work](../../OPEN-WORK.md). Raw test-results links may be unavailable.

> Historical handoff for the original simulated design, now served at `/demo`. Live integration instructions are in `../README.md`.

# Fusion frontend

Standalone frontend for exploring community markets and portfolio creation.

## Run

Requires Node.js 22 or later and Corepack.

```sh
corepack yarn install --frozen-lockfile
corepack yarn dev --port 3001
```

Open http://localhost:3001. Production commands:

```sh
corepack yarn build
corepack yarn start --port 3001
```

## Current behavior

The app starts with an in-memory demo adapter. Prices, balances, assets, rewards
and transactions are simulated. Connecting the demo wallet does not connect a
browser wallet or request signatures. Image selection stays local. Reloading the
page resets market/account state; interface preferences and drafts use browser
storage. Both English and Chinese copy are included.

Discovery, portfolio details, trading simulations, launch forms, favorites,
portfolio views and design controls are retained. Sample assets are illustrative
stock-themed fixtures, not token listings or live security prices. The demo
quote math and fee parameters are for preview behavior only.

No live wallet, chain, trading venue, RPC, token discovery service or upload
provider is configured. A future Base integration belongs behind the adapter
interfaces; there is no implied Base trading support in this handoff.

## Structure

- `src/fusion/FusionView.tsx`: existing Fusion screens and design controls.
- `src/fusion/StandaloneApp.tsx`: standalone composition, demo wallet,
  language selection and notifications.
- `src/fusion/core.ts`, `ports.ts`: models, simulation calculations and adapter
  interfaces for market data, portfolio actions and wallet state.
- `src/fusion/demo.ts`, `demoIdentity.ts`: isolated data and simulated operations.
- `src/fusion/useSnapshot.ts`: refresh lifecycle and stale-request protection.
- `src/ui/index.tsx`: local UI primitives.

Implement `FusionRuntime` to connect a real provider without putting networking
inside the view. Replace the simulation quote policy with venue-appropriate
quotes before enabling real transactions. Unsupported actions should remain
explicitly unavailable.

## Checks

```sh
corepack yarn typecheck
corepack yarn test
corepack yarn test:hydration
# With the app running on port 3001:
corepack yarn test:browser
BROWSER=firefox corepack yarn test:browser
```

Set `FRONTEND_URL` to test a different local URL. Browser checks cover desktop
and mobile discovery, demo wallet connection, launch navigation, language
selection and horizontal layout. The loader regression hydrates server-rendered markup in Chromium and Firefox
and verifies geometry and reduced motion. Install these browsers with
`corepack yarn playwright install chromium firefox` when needed.

This directory is a source-only handoff: dependencies, build output, local
credentials, deployment state and repository metadata are not included.

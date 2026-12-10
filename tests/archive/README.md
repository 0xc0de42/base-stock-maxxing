# Historical investigations

These scripts reproduce dated debugging/acceptance sessions. They may rely on
specific local ports, historical wallet addresses, ignored result files, absolute
Anvil paths or prior chain state. They are retained for evidence and diagnosis,
not included in validation and not supported as fresh-clone entrypoints.

Before reviving one, extract the reusable assertions into an explicit fixture in
`tests/fork` or `tests/browser`, parameterize inputs and paths, and verify it on an
isolated node. Do not spend migration effort converting this archive wholesale
to TypeScript. Git history preserves the original locations.

`original-launch-funding.browser.mjs` also targets a removed native funding UI
(`Basket funding`, manual metadata URI and persisted reserve controls). Cleanup
replay confirmed that its partial form fixture no longer matches the component.
It is archived rather than weakening assertions to claim current UI coverage.
Current launch behavior is covered by frontend original-launch unit tests and
fixture-specific current launch/browser scenarios.

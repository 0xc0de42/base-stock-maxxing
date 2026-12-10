# Migration compatibility fixtures

`funding-v1.json` freezes the JSON format produced by the JavaScript funding
implementation at commit `87ddf36`: twenty public Hardhat accounts, four asset
allocations expressed as decimal strings, and 62 receipt references. Transaction
hashes and block hashes are synthetic, not claims about an on-chain run. Keys are
the intentionally public development keys already documented in the demo guide.

Tests replay this file through the production verifier with a read-only provider.
Do not regenerate it from the current producer during tests: that would hide a
breaking producer/consumer change. A schema change should retain this fixture and
add an explicit migration or rejection test.

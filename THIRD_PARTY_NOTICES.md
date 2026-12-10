# Source and dependency notices

The original frontend was supplied as the user's product source. This delivery does not change its ownership or grant a new license for it. Source files carrying SPDX identifiers retain those identifiers.

Runtime and development dependencies retain their own licenses. Their versions and integrity hashes are pinned in the two package-lock.json files. Upstream Uniswap fixture artifacts and their license/source notices remain under contracts/test/fixtures. Native ABI/source provenance is recorded under contracts/contracts and frontend/src/fusion/live/server; retain these notices when redistributing derived files.

Compiler ABI/bytecode exports are supplied in contracts/dist. Full node_modules trees, signing keys, private environment files, local test manifests and build caches are intentionally absent. npm run setup recreates the pinned dependency installation.

## Demo token artwork

`frontend/public/demo-images/` contains unmodified third-party token artwork
downloaded from CoinGecko's pump.fun category. Each image's source token, original
URL, ranking snapshot, and checksum are listed in `frontend/config/demo-images.json`.
Artwork belongs to its respective creators; inclusion in this local demo does
not imply affiliation with or endorsement by those projects.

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

## cStock directory and logos

The [Coinbase Tokenized Stocks API](https://docs.base.org/sdks/tokenized-stocks/api-reference/list-tokenized-stocks)
supplies the stock directory. Each PNG in `frontend/public/cstocks/` is an
unchanged copy of an issuer-provided icon for identification in the picker.
The filename is its SHA-256 digest. `frontend/config/cstock-icons.json` maps each
contract to its file, and the original URL appears in the matching entry of
`backend/src/catalog/cstocks.json`. The list of stocks comes from
[Base](https://www.base.org/markets/stocks). Company names, logos and
trademarks belong to their respective owners.

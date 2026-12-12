# Supported sources and native launches

The picker supports Clanker, Stocks and Fusion. All and Trending are views over
these sources. The [standalone provider API](CATALOG-SERVER.md) supports
Clanker and Stocks. Fusion portfolios come from configured registries.
Only Clanker supports native launches. The [vault demo](CLANKER-VAULT-DEMO.md)
issues funded shares through a separate factory.

## Retirement boundary

Bankr discovery, native preparation, manifests, route adapters, redemptions and
claims are retired. Unsupported source parameters return HTTP 400. The former
preparation route is removed. Ticker text alone never determines provenance.
A Clanker launch with the symbol BNKR can qualify on independent evidence.

Release client and server together and start fresh snapshots. Revalidate draft
positions by address. Preserve transaction history and resolve any outstanding
claims, dependent holdings or pending operations with their owners before
switching a deployment. Removing an adapter leaves immutable contracts and
their state in place. The application provides no automatic migration.

## Local inventory on 12 December 2026

The read-only pre-migration report at `test-results/asset-catalog/pre-migration.json`
records 102 portfolios at local block 68,001,978
(`0x6d06e7e697de3e1da90e7242d8d1911982570e069a1a71bc169d5ade226deb27`).
It includes addresses, creators, symbols, share supplies and constituent backing.

| Owning factory | Version | Portfolios |
| --- | --- | ---: |
| `0xf0Bd6Bd7aa3d3c8321E0936ba008Ca9DE3D2439A` | v5 | 1 |
| `0xc4724C5118f7816fac0a1850F845aC8E4dE363c6` | v5 | 5 |
| `0xdd9806a6A669581F69D17812039DA1E834ee3491` | v2 | 96 |

The v2 routes recorded only the Clanker v5 hook. This report covers the three
configured local registries. It does not enumerate wallet journals, pending
transactions, outstanding external claims or other deployments. Recheck those
dependencies separately before any further rollout.

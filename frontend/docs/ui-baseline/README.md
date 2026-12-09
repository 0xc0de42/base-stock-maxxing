# Original H0 and L2 baseline

Captured from commit `7db961ca04a61b0ad799d8a7c38a274cca812569` in Chromium, using a production build of the original `/` frontend. The English captures use a fixed browser clock, reduced motion, and a synthetic `/api/assets` response. The token names and figures illustrate the original layout. The host's demo ticker, totals, and wallet still come from its demo runtime.

| Screen | Desktop (1440 × 1000) | Mobile (390 × 844) |
| --- | --- | --- |
| H0 discovery with wallet disconnected | [Hero and markets](h0-desktop.png) · [Markets after scrolling](h0-desktop-markets.png) | [Hero](h0-mobile.png) · [Markets after scrolling](h0-mobile-markets.png) |
| L2 `02 Vault` with demo wallet connected | [Vault asset picker](l2-desktop.png) | [Vault asset picker after scrolling](l2-mobile.png) |

## Behavior recorded

- H0 opens on the hero and Community markets. The original trending list renders without an HTML table. On desktop it shows `#`, Market, Quick Buy, Price, 24h, MCap, Vault, Vault 7d, 24h Vol, and Holders. Native catalog rows have disabled Quick Buy. The first star click connects the demo wallet and the second star click adds the token to Favorites.
- Launch a market opens the four-step form. `02 Vault` contains the asset search, Filters, and the **All**, **Selected**, **Clanckr**, and **Trending** tabs. The picker table columns are `#`, Token, Creator, Created, 1h, 4h, 12h, 24h, Volume (24h), Liquidity, and MCap. The table scrolls horizontally inside its panel on mobile, and the last tab is clipped at 390 px in the original toolbar. Clicking MCap cycles descending, ascending, then feed order.
- In the capture, All and Clanckr show the same 12 recent fixtures and Trending shows six. Selecting KESTREL and setting its weight to 20% survives switching feeds, searching for FERN, opening Selected, and reloading the page. The vault displays its draft-only launch message. These checks use the original demo host without a fork or wallet provider.

## Reproduce

From the current repository root, create a detached worktree and run the original frontend in one terminal.

```bash
git worktree add --detach /tmp/fusion-original-ui 7db961ca04a61b0ad799d8a7c38a274cca812569
cd /tmp/fusion-original-ui/frontend
npm ci
npm run build
npm run start -- --hostname 127.0.0.1 --port 3018
```

In another terminal, from the current repository root, install the capture dependencies and run the script. It writes the six PNGs here and checks the original interaction flow. The original external Google Fonts stylesheet can affect typography if it is unreachable.

```bash
npm --prefix frontend ci
cd frontend
npx playwright install chromium
node docs/ui-baseline/capture.mjs
```

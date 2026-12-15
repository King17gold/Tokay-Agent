# Tokay Agent

**Ask anything. Trade with rules. Pay in any token.**

Tokay Agent is a personal crypto agent on Solana, built for the Superteam
Long Tail hackathon (AI Agents track, CoinGecko API). You chat in plain
English and the agent does real work with live market and onchain data:
charts explained simply, trade plans with take-profit/stop-loss and a risk
guard, copy trading of verified publishers with onchain proof, a full
wallet, and OwoMint checkout inside the app.

## Run it

No build step. Either open `index.html` in a browser, or serve the folder:

```bash
cd tokay-agent
python3 -m http.server 8000
# then open http://localhost:8000
```

## Pages

- **Login / Create account** — animated landing with half-phone preview.
  Email + 6-digit code, Continue with Google, Connect wallet (web),
  Import wallet. No KYC.
- **Home** — balance card with circular Add funds, live SOL chart card
  (1H/24H/7D/1M), quick actions, Happening now.
- **Chat** — the agent. Parses price/chart requests, "why is it pumping",
  trending, wallet balance, long/short trade plans (risk %, leverage,
  TP/SL) checked against your Settings caps, OwoMint payment links,
  copy-trader guidance, help. Chart and trade-plan cards render in chat.
- **Bots** — ranked publishers who publish trades from chat, category
  filters, live feed, Copy popup with safety limits, Ask Tokay per
  publisher, publisher profiles, transaction detail with onchain proof.
- **Wallet** — assets with live prices, Send / Receive (real QR) / Swap
  (Jupiter quote) / Scan (camera QR), Add funds, OwoMint payment links.
- **Markets** — search, categories, live token list with sparklines,
  Trade popup (Long/Short, leverage capped by Settings, TP/SL bar,
  risk guard, Publish this trade, Ask Tokay).
- **Settings** — Profile, Account & Security, Trading & Risk, Copy
  Trading, Wallet & Payments, Agent & Notifications, Appearance, Help.
  Values persist and actually control the Trade popup and agent.

## Integrations

- **CoinGecko Crypto API** — live prices, charts and token logos from
  `api.coingecko.com/api/v3` (`/coins/markets`,
  `/coins/{id}/market_chart`), plus trending search (`/search/trending`,
  chat: "trending coins"). Works without a key at public rate limits;
  add a key in `CONFIG.COINGECKO_API_KEY` in `index.html` for higher
  limits. If the network is unreachable the UI keeps last known prices
  so nothing breaks.
- **CoinGecko On-chain DEX API (GeckoTerminal)** — "Trending on Solana
  DEX" on Markets and chat ("what's hot on Solana") from
  `api.geckoterminal.com/api/v2/networks/solana/trending_pools` (pool
  price, 24h change, liquidity/`reserve_in_usd`, 24h volume, FDV;
  cached 5 minutes). Chat safety checks ("is BONK safe?", or paste a
  mint address) use `/networks/solana/tokens/{mint}/pools` for the
  biggest pool's liquidity/volume and a plain-English rug-risk read —
  never a safety guarantee. The keyless GeckoTerminal tier is used
  because CoinGecko `/onchain/*` endpoints return 401 without a key.
- **CoinGecko Wallet API** — when `CONFIG.COINGECKO_API_KEY` is set, the
  Wallet page shows a "CoinGecko Wallet PnL" card (realized/unrealized
  PnL, tokens tracked) from `/onchain/wallets/{address}/pnl` and
  `/onchain/wallets/{address}/balances?networks=solana`, trying
  `pro-api.coingecko.com` first, then `api.coingecko.com`. This is a
  paid Analyst-plan API; without a key (or if the key lacks access) the
  card says so plainly and shows no invented numbers. Wallet balances
  always come from Solana RPC, never from this API.
- **Privy (email login + embedded Solana wallet)** — integration-ready.
  Create an app at privy.io and put its app ID in `CONFIG.PRIVY_APP_ID`.
  Until then the email/code flow runs as a local session and generates a
  local wallet address so the full product can be tried end to end.
  Real email delivery and embedded-wallet signing switch on with the
  Privy app ID; they are not live without it.
- **Connect wallet** — uses an injected Solana wallet (Phantom) on web
  when present.
- **Jupiter** — swap quotes from the public Jupiter quote API, with a
  computed-rate fallback.
- **OwoMint / Solana Pay** — payment links build a real `solana:` URL
  (recipient, amount, reference, label, memo) and render it as a QR code.
- **Card on-ramp** — Add funds links out to a licensed provider
  (`CONFIG.ONRAMP_URL`). Card checkout needs that provider account
  approved; Tokay Agent never touches card details.

## What Favour needs to supply

1. **Privy app ID** (free at privy.io) — turns on real email codes and
   embedded Solana wallets.
2. **CoinGecko API key** (optional) — higher rate limits.
3. **GitHub account/repo** — to publish this folder.
4. **Superteam Earn account** — to submit before
   **2026-12-15 23:59 UTC**.

## Track fit — AI Agents

The agent is the product: it reads live CoinGecko market/onchain data,
explains it in plain English, builds risk-checked trade plans, ranks
copy-trading publishers by verified onchain results, and prepares
payments — with the user confirming and signing every action.

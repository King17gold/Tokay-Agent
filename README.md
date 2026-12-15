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
- **Privy (email/Google login + embedded Solana wallet)** — live.
  `CONFIG.PRIVY_APP_ID` is set; email 6-digit codes, Google OAuth,
  session restore and embedded Solana wallet creation work on the live
  site. Import wallet derives the address locally and keeps the key in
  memory only — never stored, never sent.
- **Supabase (profile sync + payment IDs)** — live. Profiles (name,
  payment ID `@username`, nickname, bio, X handle, settings) sync
  through a Privy-verified Edge Function (`supabase/` in this repo);
  public reads resolve a payment ID to name + wallet in Send before
  the user confirms. Schema and function source are in `supabase/`.
- **Connect wallet** — uses an injected Solana wallet (Phantom/Solflare)
  on web when present.
- **Send / Swap signing** — real SOL + listed SPL token transfers and
  Jupiter Swap (`api.jup.ag/swap/v1`, lite host fallback) sign and
  broadcast across Privy embedded, imported key and Phantom/Solflare.
  Activity and notifications record only confirmed signatures, with
  Solscan links. Leveraged Trade execution is not live yet; the app
  saves the risk-checked plan and says so plainly.
- **OwoMint / Solana Pay** — payment links build a real `solana:` URL
  (recipient, amount, reference, label, memo) and render it as a QR code.
- **Card on-ramp** — Add funds links out to a licensed provider
  (`CONFIG.ONRAMP_URL`). Card checkout needs that provider account
  approved; Tokay Agent never touches card details.

## What is left before submission

1. **Push + tiny live test** of the Send/Swap signing build with a
   funded wallet (small SOL send first), confirming Solscan links.
2. **Demo video** under 3 minutes.
3. **Superteam Earn submission** in the AI Agents track before
   **2026-12-15 23:59 UTC**.
4. Optional: a free CoinGecko Demo API key for higher rate limits
   (the paid Wallet API is not required).

## Track fit — AI Agents

The agent is the product: it reads live CoinGecko market/onchain data,
explains it in plain English, builds risk-checked trade plans, ranks
copy-trading publishers by verified onchain results, and prepares
payments — with the user confirming and signing every action.

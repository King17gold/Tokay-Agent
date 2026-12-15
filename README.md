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

- **CoinGecko API** — live prices, charts, trending data and token logos
  from `api.coingecko.com/api/v3`. Works without a key at public rate
  limits; add a key in `CONFIG.COINGECKO_API_KEY` in `index.html` for
  higher limits. If the network is unreachable the UI keeps last known
  prices so nothing breaks.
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

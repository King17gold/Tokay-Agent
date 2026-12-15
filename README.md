# Tokay Agent

**Ask anything. Trade with rules. Pay in any token.**

Tokay Agent is a personal crypto agent on Solana, built for the Superteam
Long Tail hackathon (AI Agents track, CoinGecko API). You chat in plain
English and the agent does real work with live market and onchain data:
charts explained simply, trade plans with take-profit/stop-loss and a risk
guard, copy trading of verified publishers with onchain proof, a full
wallet, and OwoMint checkout inside the app.

**Live app:** https://king17gold.github.io/Tokay-Agent/
**Repo:** https://github.com/King17gold/Tokay-Agent

## Screenshots

| Home | Chat | CoinGecko DEX data | Wallet |
| --- | --- | --- | --- |
| ![Home](screenshots/01-home.png) | ![Chat](screenshots/02-chat.png) | ![CoinGecko DEX data](screenshots/03-coingecko-dex.png) | ![Wallet](screenshots/04-wallet.png) |

Market data shown in the app and screenshots is provided by CoinGecko.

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
- **Chat** — the agent, with a real LLM brain (Gemini, via a Supabase
  Edge Function) and CoinGecko tools. Ask about prices, charts, why a
  token is moving, what is hot on Solana, or paste a contract address
  for token details, socials and a market thesis. It remembers context
  in the conversation, builds risk-checked trade plans, and can open a
  spot trade from chat after you confirm and sign.
- **Bots** — real published trades from Supabase, grouped by publisher,
  each with entry, TP/SL and a link to the onchain transaction. No
  seeded publishers: an empty feed says so plainly. Copy limits can be
  saved; automatic copy execution is not live yet.
- **Wallet** — assets with live prices, Send / Receive (real QR) / Swap
  (Jupiter quote) / Scan (camera QR), Add funds, OwoMint payment links.
- **Markets** — search, categories, live token list with sparklines,
  Trade popup (Long/Short, leverage capped by Settings, TP/SL bar,
  risk guard, Publish this trade, Ask Tokay).
- **Settings** — Profile, Account & Security, Trading & Risk, Copy
  Trading, Wallet & Payments, Agent & Notifications, Appearance, Help.
  Values persist and actually control the Trade popup and agent.

## How CoinGecko API is used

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
CoinGecko is the data layer for everything CoinGecko provides: prices,
candlestick charts, trending coins, Solana DEX pools, token details by
symbol or contract address, socials, liquidity and market thesis inputs.
The agent calls these as tools server-side, so answers use live data
instead of invented numbers. Data is attributed in the app wherever it
is shown ("Live CoinGecko data" / "Prices by CoinGecko").

## How Solana is used

Solana mainnet is where value actually moves. Privy embedded wallets
(and imported or connected wallets) sign real transactions: SOL/SPL
sends, Jupiter swaps, spot long/short trades opened from chat, and
OwoMint Solana Pay payment links with QR codes. Balances and activity
come from Solana RPC. Published trades store the transaction signature
so anyone can verify them on Solscan. Proven on mainnet during the
hackathon: a 0.001 SOL send and a 0.01 SOL to USDC Jupiter swap, both
finalized, plus a published $0.50 long SOL spot trade with automatic
TP/SL watching.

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
  Solscan links. Spot trades execute for real; leveraged perpetuals
  are not live yet and the app says so plainly. Automatic TP/SL uses a
  Jupiter Trigger OCO order when eligible ($10+ and API key), otherwise
  an in-app watcher that checks the CoinGecko price every 30 seconds
  while the app is open and sells via Jupiter at TP/SL.
- **OwoMint / Solana Pay** — payment links build a real `solana:` URL
  (recipient, amount, reference, label, memo) and render it as a QR code.
- **Card on-ramp** — Add funds links out to a licensed provider
  (`CONFIG.ONRAMP_URL`). Card checkout needs that provider account
  approved; Tokay Agent never touches card details.

## Setup

The frontend is a single static `index.html` with no build step (see
"Run it" above). To run your own copy with working sign-in and agent:

1. Create a Privy app, enable email + Google login and Solana embedded
   wallets, and put the app ID in `CONFIG.PRIVY_APP_ID` in `index.html`.
   Add your site origin to Privy's allowed origins.
2. Create a Supabase project, run `supabase/schema.sql`, and deploy the
   Edge Functions in `supabase/functions/` (`agent-chat`,
   `profile-sync`, `publish-trade`). Put the project URL and anon key
   in `CONFIG.SUPABASE_URL` / `CONFIG.SUPABASE_ANON_KEY`.
3. Set the Edge Function secrets listed in `.env.example`
   (`GEMINI_API_KEY` for the agent brain; optional model overrides).
   Never commit real keys.
4. Optional: a CoinGecko API key in `CONFIG.COINGECKO_API_KEY` for
   higher rate limits. The app works keyless at public limits.

## Built for this hackathon

Tokay Agent was built from scratch during the Long Tail hackathon
window (from 1 December 2026 onwards): the full app UI, Privy auth and
embedded wallets, Supabase profiles and payment IDs, the Gemini agent
with CoinGecko tools, live candlestick charts, mainnet send/swap/spot
trades, automatic TP/SL, Bots publishing, and OwoMint checkout.

## Honest limits

- Leveraged perpetuals are not live; spot trades are.
- Card on-ramp depends on provider approval for the user's country;
  the app never touches card details.
- The TP/SL watcher fallback only runs while the app is open.

## Track fit — AI Agents

The agent is the product: it reads live CoinGecko market/onchain data,
explains it in plain English, builds risk-checked trade plans, ranks
copy-trading publishers by verified onchain results, and prepares
payments — with the user confirming and signing every action.

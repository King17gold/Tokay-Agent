// Tokay Agent — agent-chat Edge Function
//
// The real brain behind Tokay Chat. Verifies the caller's Privy access
// token (ES256 JWT, same as profile-sync), then calls Gemini
// (gemini-3.5-flash-lite) with a plain-English Tokay personality, the
// conversation history, and tool declarations. CoinGecko / GeckoTerminal
// tools run server-side here; create_payment_link and trade_plan return
// "actions" the app renders with its existing card builders (the app
// owns the wallet, so it builds the actual link / plan numbers).
//
// Deploy: Supabase dashboard -> Edge Functions -> new function
// "agent-chat", paste this file, turn OFF "Verify JWT with legacy
// secret" (the Privy token is verified here, not by Supabase Auth).
// Secrets: GEMINI_API_KEY (required for the agent; without it this
// returns 503 {error:"agent_not_configured"} and the app falls back to
// its local intents). Optional: PRIVY_APP_ID, COINGECKO_API_KEY,
// GEMINI_MODEL.

import { createRemoteJWKSet, jwtVerify } from "npm:jose@5";

const PRIVY_APP_ID = Deno.env.get("PRIVY_APP_ID") ??
  "cmxo5sip1000i0glahuhojwnq";
const GEMINI_API_KEY = Deno.env.get("GEMINI_API_KEY") ?? "";
const GEMINI_MODEL = Deno.env.get("GEMINI_MODEL") ?? "gemini-3.5-flash-lite";
const GEMINI_FALLBACK_MODEL = Deno.env.get("GEMINI_FALLBACK_MODEL") ??
  "gemini-3.6-flash";
const COINGECKO_API_KEY = Deno.env.get("COINGECKO_API_KEY") ?? "";

const jwks = createRemoteJWKSet(
  new URL(`https://auth.privy.io/api/v1/apps/${PRIVY_APP_ID}/jwks.json`),
);

const ALLOWED_ORIGINS = new Set([
  "https://king17gold.github.io",
  "http://localhost:8000",
  "http://127.0.0.1:8000",
]);

function corsHeaders(req: Request): Record<string, string> {
  const origin = req.headers.get("Origin") ?? "";
  return {
    "Access-Control-Allow-Origin": ALLOWED_ORIGINS.has(origin)
      ? origin
      : "https://king17gold.github.io",
    "Access-Control-Allow-Headers":
      "authorization, apikey, content-type, x-privy-token",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Vary": "Origin",
  };
}

function json(req: Request, status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders(req), "Content-Type": "application/json" },
  });
}

// Known tokens the app ships with. Anything else is resolved through
// CoinGecko search so the agent is not limited to this list.
const KNOWN: Record<string, { id: string; mint: string }> = {
  SOL: { id: "solana", mint: "So11111111111111111111111111111111111111112" },
  BTC: { id: "bitcoin", mint: "" },
  ETH: { id: "ethereum", mint: "" },
  BONK: { id: "bonk", mint: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263" },
  JUP: {
    id: "jupiter-exchange-solana",
    mint: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN",
  },
  USDC: {
    id: "usd-coin",
    mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  },
  WIF: { id: "dogwifcoin", mint: "EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm" },
  POPCAT: { id: "popcat", mint: "7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2hr" },
  RAY: { id: "raydium", mint: "4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R" },
  PYTH: { id: "pyth-network", mint: "HZ1JovNiVvGrGNiiYvEozEVgZ58xaU3RKwX8eACQBCt3" },
};

async function cg(path: string): Promise<any> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (COINGECKO_API_KEY) headers["x-cg-demo-api-key"] = COINGECKO_API_KEY;
  const r = await fetch(`https://api.coingecko.com/api/v3${path}`, {
    headers,
  });
  if (!r.ok) throw new Error(`CoinGecko ${r.status}`);
  return await r.json();
}

async function gt(path: string): Promise<any> {
  const r = await fetch(`https://api.geckoterminal.com/api/v2${path}`, {
    headers: { accept: "application/json" },
  });
  if (!r.ok) throw new Error(`GeckoTerminal ${r.status}`);
  return await r.json();
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Normalise for exact matching only: "Pi Network", "pi-network" and
// "pi network" are the same; "TWO" never matches "Pi Network".
function normName(v: unknown): string {
  return String(v ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}
function exactCoinMatch(c: any, query: string): boolean {
  const q = String(query || "").trim();
  if (!q) return false;
  return String(c?.symbol || "").toUpperCase() === q.toUpperCase() ||
    normName(c?.name) === normName(q) ||
    normName(c?.id) === normName(q);
}
function byRank(a: any, b: any): number {
  const ra = num(a?.market_cap_rank) ?? Number.MAX_SAFE_INTEGER;
  const rb = num(b?.market_cap_rank) ?? Number.MAX_SAFE_INTEGER;
  return ra - rb;
}

async function resolveCoin(
  symbolOrName: string,
): Promise<{ id: string; symbol: string; mint: string }> {
  const query = String(symbolOrName || "").trim();
  const key = query.toUpperCase();
  if (KNOWN[key]) return { id: KNOWN[key].id, symbol: key, mint: KNOWN[key].mint };
  // Known coin by exact name/id too (e.g. "solana", "bonk").
  for (const [sym, k] of Object.entries(KNOWN)) {
    if (normName(k.id) === normName(query)) {
      return { id: k.id, symbol: sym, mint: k.mint };
    }
  }
  const j = await cg(`/search?query=${encodeURIComponent(query)}`);
  const coins = (j?.coins ?? []) as any[];
  // Exact symbol/name/id ONLY. Never fall back to coins[0]: CoinGecko
  // search for "TWO" returns Pi Network first, which rendered a stray
  // Pi card for a TWO/SOL DEX token that CoinGecko has not listed.
  const exact = coins.filter((c) => exactCoinMatch(c, query)).sort(byRank);
  // A spaceless query is a symbol first ("WIF"); a spaced query is a
  // name first ("Pi Network"). Within exact matches prefer that kind.
  const preferSymbol = !/\s/.test(query);
  const pick = exact.find((c) =>
    preferSymbol
      ? String(c.symbol || "").toUpperCase() === key
      : normName(c.name) === normName(query)
  ) ?? exact[0];
  if (!pick) {
    throw new Error(
      `No exact CoinGecko coin for "${query}" (symbol, name or id). ` +
        `It may be an unlisted DEX token — ask for its contract address (CA) instead of substituting another coin.`,
    );
  }
  return {
    id: pick.id,
    symbol: String(pick.symbol || key).toUpperCase(),
    mint: "",
  };
}

async function marketRow(id: string): Promise<any> {
  const rows = await cg(
    `/coins/markets?vs_currency=usd&ids=${encodeURIComponent(id)}` +
      `&price_change_percentage=24h,7d`,
  );
  if (!Array.isArray(rows) || !rows[0]) throw new Error("No market data");
  return rows[0];
}

function num(v: unknown): number | null {
  const n = typeof v === "number" ? v : parseFloat(String(v ?? ""));
  return Number.isFinite(n) ? n : null;
}

const CA_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
function isCA(v: string): boolean { return CA_RE.test(String(v || "").trim()); }
function stripHtml(v: unknown): string {
  return String(v ?? "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
}
function firstUrl(v: unknown): string | null {
  const arr = Array.isArray(v) ? v : [v];
  for (const x of arr) {
    const u = String(x || "").trim();
    if (/^https?:\/\//i.test(u)) return u;
  }
  return null;
}
function handleUrl(v: unknown, base: string): string | null {
  const s = String(v ?? "").trim();
  if (!s) return null;
  if (/^https?:\/\//i.test(s)) return s;
  return `${base}/${s.replace(/^@/, "")}`;
}
function socialsFromCoin(coin: any): Record<string, string | null> {
  const l = coin?.links ?? {};
  const chats = (Array.isArray(l.chat_url) ? l.chat_url : [l.chat_url])
    .map((u: any) => String(u || "").trim())
    .filter((u: string) => /^https?:\/\//i.test(u));
  return {
    website: firstUrl(l.homepage),
    twitter: handleUrl(l.twitter_screen_name, "https://x.com") ??
      chats.find((u: string) => /(?:x|twitter)\.com\//i.test(u)) ?? null,
    telegram: handleUrl(l.telegram_channel_identifier, "https://t.me") ??
      chats.find((u: string) => /t\.me\//i.test(u)) ?? null,
    discord: chats.find((u: string) => /discord/i.test(u)) ?? null,
    github: firstUrl(l.repos_url?.github),
    reddit: firstUrl(l.subreddit_url),
  };
}
function hasSocials(soc: Record<string, string | null>): boolean {
  return Object.values(soc).some(Boolean);
}
// CoinGecko first: Crypto API + CoinGecko On-chain DEX API. The
// on-chain endpoints mirror GeckoTerminal (CoinGecko's onchain API);
// try CoinGecko host first, fall back to GeckoTerminal host only.
async function cgOnchain(path: string): Promise<any> {
  try { return await cg(`/onchain${path}`); }
  catch (_e) { return await gt(path); }
}
function parsePools(j: any): any[] {
  const included: Record<string, any> = {};
  for (const inc of (j?.included ?? []) as any[]) included[inc.id] = inc;
  return ((j?.data ?? []) as any[]).map((pool) => {
    const a = pool.attributes ?? {};
    const dexId = pool.relationships?.dex?.data?.id;
    const baseId = pool.relationships?.base_token?.data?.id;
    const quoteId = pool.relationships?.quote_token?.data?.id;
    const strip = (id: any) => String(id || "").replace(/^solana_/, "");
    return {
      name: a.name ?? null,
      pool_address: a.address ?? strip(pool.id) ?? null,
      dex: dexId ? (included[dexId]?.attributes?.name ?? strip(dexId)) : null,
      base_token_address: strip(baseId) || null,
      base_symbol: included[baseId]?.attributes?.symbol ?? null,
      quote_symbol: String(included[quoteId]?.attributes?.symbol || "").toUpperCase() || null,
      price_usd: num(a.base_token_price_usd),
      change_1h_pct: num(a.price_change_percentage?.h1),
      change_24h_pct: num(a.price_change_percentage?.h24),
      liquidity_usd: num(a.reserve_in_usd),
      volume_24h_usd: num(a.volume_usd?.h24),
      fdv_usd: num(a.fdv_usd),
      market_cap_usd: num(a.market_cap_usd),
    };
  }).sort((a, b) => (b.liquidity_usd ?? 0) - (a.liquidity_usd ?? 0));
}
function thesisInputs(d: Record<string, any>): Record<string, unknown> {
  const vol = num(d.volume_24h_usd), liq = num(d.liquidity_usd);
  return {
    volume_to_liquidity_ratio: vol != null && liq ? Math.round((vol / liq) * 100) / 100 : null,
    momentum_24h_pct: d.change_24h_pct ?? null,
    liquidity_read: liq == null ? "unknown"
      : liq < 10000 ? "very low — high rug/slippage risk"
      : liq < 50000 ? "low — swings hard on small trades"
      : liq < 250000 ? "moderate — tradable but thin"
      : "healthier for a Solana DEX token",
  };
}
async function coinSocials(coinId: string): Promise<{coin:any, socials:Record<string,string|null>}> {
  const path = `/coins/${encodeURIComponent(coinId)}?localization=false&tickers=false&market_data=true&community_data=false&developer_data=false&sparkline=false`;
  try {
    const coin = await cg(path);
    return { coin, socials: socialsFromCoin(coin) };
  } catch (e) {
    // Keyless CoinGecko rate-limits (429) easily; one retry so a busy
    // moment does not turn into a false "socials not listed".
    if (!/CoinGecko (429|5\d\d)/.test(String(e))) throw e;
    await sleep(1500);
    const coin = await cg(path);
    return { coin, socials: socialsFromCoin(coin) };
  }
}

// Resolve the CoinGecko coin (for socials) behind a Solana CA.
// coingecko_coin_id from the on-chain API is often missing, so fall
// back: known mint -> exact symbol/name search candidates, each
// verified by platforms.solana === CA before trusting its socials.
async function coinForCA(
  ca: string,
  coinIdHint: string,
  symbol: string,
  name: string,
): Promise<{ coin: any; socials: Record<string, string | null>; coinId: string } | null> {
  const known = Object.values(KNOWN).find((k) => k.mint && k.mint === ca);
  const candidateIds: string[] = [];
  const add = (id: unknown) => {
    const s = String(id || "").trim();
    if (s && !candidateIds.includes(s)) candidateIds.push(s);
  };
  add(known?.id);
  add(coinIdHint);
  for (const q of [symbol, name]) {
    if (known || !q || candidateIds.length >= 5) continue;
    try {
      const j = await cg(`/search?query=${encodeURIComponent(q)}`);
      const exact = ((j?.coins ?? []) as any[])
        .filter((c) =>
          String(c.symbol || "").toUpperCase() === symbol.toUpperCase() ||
          (name && normName(c.name) === normName(name))
        )
        .sort(byRank);
      for (const c of exact.slice(0, 3)) add(c.id);
    } catch (_e) { /* search is a fallback; hints above may suffice */ }
    if (known || coinIdHint) break; // hint present: one search round is enough
  }
  for (const id of candidateIds.slice(0, 5)) {
    try {
      const got = await coinSocials(id);
      const mint = String(got.coin?.platforms?.solana || "");
      // Known/hint ids are trusted; search candidates must prove the
      // CA is theirs, so a same-symbol impostor never lends socials.
      if (mint === ca || id === known?.id || id === coinIdHint) {
        return { ...got, coinId: id };
      }
    } catch (_e) { /* try next candidate */ }
  }
  return null;
}

type Action = Record<string, unknown>;

// Push a card action once. The model can repeat a tool call across
// rounds; identical cards must not stack in the chat.
function pushAction(actions: Action[], action: Action): void {
  const key = [
    action.type,
    action.coin_id ?? action.ca ?? action.symbol ?? "",
    action.days ?? action.amount ?? action.side ?? "",
    action.currency ?? "",
  ].join("|");
  const dupe = actions.some((a) =>
    [
      a.type,
      a.coin_id ?? a.ca ?? a.symbol ?? "",
      a.days ?? a.amount ?? a.side ?? "",
      a.currency ?? "",
    ].join("|") === key
  );
  if (!dupe) actions.push(action);
}

// Execute one tool call. Returns the JSON handed back to Gemini as the
// function response; may also push a card action for the app to render.
async function runTool(
  name: string,
  args: Record<string, any>,
  ctx: Record<string, any>,
  actions: Action[],
): Promise<Record<string, unknown>> {
  switch (name) {
    case "get_price": {
      const coin = await resolveCoin(String(args.symbol || "SOL"));
      const m = await marketRow(coin.id);
      return {
        symbol: coin.symbol,
        name: m.name,
        price_usd: m.current_price,
        change_24h_pct: m.price_change_percentage_24h,
        change_7d_pct: m.price_change_percentage_7d_in_currency ?? null,
        volume_24h_usd: m.total_volume,
        market_cap_usd: m.market_cap,
        market_cap_rank: m.market_cap_rank,
        source: "CoinGecko",
      };
    }
    case "get_chart": {
      const coin = await resolveCoin(String(args.symbol || "SOL"));
      const days = Math.min(90, Math.max(1, Math.round(num(args.days) ?? 7)));
      const [m, chart] = await Promise.all([
        marketRow(coin.id),
        cg(
          `/coins/${encodeURIComponent(coin.id)}/market_chart` +
            `?vs_currency=usd&days=${days}`,
        ),
      ]);
      const pts = ((chart?.prices ?? []) as any[])
        .map((p) => num(p?.[1]))
        .filter((p): p is number => p != null);
      // Downsample to ~60 points for the card + the model summary.
      const step = Math.max(1, Math.floor(pts.length / 60));
      const sampled = pts.filter((_, i) => i % step === 0);
      if (pts.length && sampled[sampled.length - 1] !== pts[pts.length - 1]) {
        sampled.push(pts[pts.length - 1]);
      }
      const rangePct = sampled.length > 1 && sampled[0]
        ? ((sampled[sampled.length - 1] - sampled[0]) / sampled[0]) * 100
        : null;
      pushAction(actions, {
        type: "chart",
        symbol: coin.symbol,
        coin_id: coin.id,
        days,
        label: `${days}D`,
        points: sampled,
        price_usd: m.current_price,
        change_24h_pct: m.price_change_percentage_24h,
        volume_24h_usd: m.total_volume,
        image: m.image ?? "",
      });
      return {
        symbol: coin.symbol,
        days,
        price_usd: m.current_price,
        change_24h_pct: m.price_change_percentage_24h,
        range_change_pct: rangePct,
        range_high_usd: sampled.length ? Math.max(...sampled) : null,
        range_low_usd: sampled.length ? Math.min(...sampled) : null,
        volume_24h_usd: m.total_volume,
        note: "A chart card is shown to the user under your reply.",
        source: "CoinGecko",
      };
    }
    case "trending": {
      const j = await cg("/search/trending");
      const coins = ((j?.coins ?? []) as any[]).slice(0, 7).map((c) => {
        const it = c.item ?? {};
        return {
          name: it.name,
          symbol: String(it.symbol || "").toUpperCase(),
          price_usd: it.data?.price ?? null,
          change_24h_pct:
            it.data?.price_change_percentage_24h?.usd ?? null,
          market_cap_rank: it.market_cap_rank ?? null,
          coin_id: it.id ?? null,
        };
      });
      return { coins, source: "CoinGecko trending search" };
    }
    case "dex_hot": {
      const j = await cgOnchain(
        "/networks/solana/trending_pools?include=base_token,quote_token,dex",
      );
      const pools = parsePools(j)
        .filter((p) =>
          ["SOL", "WSOL", "USDC", "USDT"].includes(p.quote_symbol) ||
          /\/(SOL|WSOL|USDC|USDT)\b/i.test(p.name || "")
        )
        .sort((a, b) => (b.volume_24h_usd ?? 0) - (a.volume_24h_usd ?? 0))
        .slice(0, 5);
      return {
        pools,
        source: "CoinGecko On-chain DEX API",
        warning: "Trending is not a safety signal. Each pool includes base_token_address (the CA) — use token_details with that CA for follow-ups about CA, socials or thesis. Never say you do not have the CA.",
      };
    }
    case "token_safety": {
      let mint = String(args.mint || "").trim();
      let label = mint ? `${mint.slice(0, 4)}…${mint.slice(-4)}` : "";
      if (!mint) {
        const coin = await resolveCoin(String(args.symbol || ""));
        mint = coin.mint;
        label = coin.symbol;
        if (!mint) {
          return {
            error:
              `${coin.symbol} has no known Solana mint here. Ask the user to paste the mint address.`,
          };
        }
      }
      const j = await cgOnchain(
        `/networks/solana/tokens/${encodeURIComponent(mint)}/pools` +
          `?include=dex,base_token,quote_token&page=1`,
      );
      const included: Record<string, any> = {};
      for (const inc of (j?.included ?? []) as any[]) included[inc.id] = inc;
      const pools = ((j?.data ?? []) as any[])
        .map((p) => {
          const a = p.attributes ?? {};
          const dexId = p.relationships?.dex?.data?.id;
          return {
            name: a.name,
            dex: dexId ? included[dexId]?.attributes?.name : null,
            price_usd: num(a.base_token_price_usd),
            change_24h_pct: num(a.price_change_percentage?.h24),
            liquidity_usd: num(a.reserve_in_usd),
            volume_24h_usd: num(a.volume_usd?.h24),
            fdv_usd: num(a.fdv_usd),
          };
        })
        .sort((a, b) => (b.liquidity_usd ?? 0) - (a.liquidity_usd ?? 0));
      if (!pools.length) {
        return {
          token: label,
          mint,
          pools_found: 0,
          read:
            "No Solana DEX pools found. No pool means no easy way to sell — high risk.",
        };
      }
      const top = pools[0];
      const liq = top.liquidity_usd ?? 0;
      const read = liq < 10000
        ? "Very low liquidity. Even a small sell can crash the price. High rug risk."
        : liq < 50000
        ? "Low liquidity. Price will swing hard on small trades."
        : liq < 250000
        ? "Moderate liquidity. Tradable but thin; expect slippage."
        : "Healthier liquidity for a Solana DEX token, but liquidity alone does not make a token safe.";
      return {
        token: label,
        mint,
        biggest_pool: top,
        pools_found: pools.length,
        read,
        limits:
          "Liquidity-only check. Holders, mint authority and contract are NOT checked. Not a safety guarantee.",
        source: "CoinGecko On-chain DEX API",
        ca: mint,
      };
    }
    case "token_details": {
      const query = String(args.query || args.symbol || args.mint || "").trim();
      if (!query) return { error: "Ask the user for a token symbol, name, or Solana contract address (CA)." };
      // --- Contract address path: CoinGecko On-chain DEX API ---
      if (isCA(query)) {
        const ca = query;
        let tokenAttrs: any = null, coinId = "";
        try {
          const tj = await cgOnchain(`/networks/solana/tokens/${encodeURIComponent(ca)}`);
          tokenAttrs = tj?.data?.attributes ?? null;
          // Only trust attrs that are actually for this CA.
          if (tokenAttrs?.address && tokenAttrs.address !== ca) tokenAttrs = null;
          coinId = String(tokenAttrs?.coingecko_coin_id || "");
        } catch (_e) { /* pools below may still resolve it */ }
        const pj = await cgOnchain(
          `/networks/solana/tokens/${encodeURIComponent(ca)}/pools?include=dex,base_token,quote_token&page=1`,
        );
        // Only pools where this CA is the base token; a pool where it
        // is the quote side describes a different token.
        const pools = parsePools(pj).filter((p) => p.base_token_address === ca);
        const top = pools[0] ?? null;
        if (!tokenAttrs && !top) {
          return { ca, found: false, source: "CoinGecko On-chain DEX API",
            read: "CoinGecko has no Solana token/pool for this CA. It may be brand new, on another chain, or a wrong address. Do not invent details." };
        }
        let socials: Record<string, string | null> = { website:null, twitter:null, telegram:null, discord:null, github:null, reddit:null };
        let categories: string[] = [], description = "";
        // coingecko_coin_id is often missing on this path (BONK said
        // "not listed"); coinForCA falls back to known mint and
        // exact symbol/name search verified against the CA.
        const got = await coinForCA(
          ca,
          coinId,
          String(tokenAttrs?.symbol ?? top?.base_symbol ?? ""),
          String(tokenAttrs?.name ?? ""),
        );
        if (got) {
          coinId = got.coinId;
          socials = got.socials;
          categories = got.coin?.categories ?? [];
          description = stripHtml(got.coin?.description?.en).slice(0, 300);
        }
        const details: Record<string, any> = {
          name: tokenAttrs?.name ?? top?.base_symbol ?? null,
          symbol: String(tokenAttrs?.symbol ?? top?.base_symbol ?? "").toUpperCase() || null,
          ca, contract_address: ca, coin_id: coinId || null,
          image: tokenAttrs?.image_url ?? null,
          price_usd: num(tokenAttrs?.price_usd) ?? top?.price_usd ?? null,
          change_24h_pct: top?.change_24h_pct ?? null,
          change_1h_pct: top?.change_1h_pct ?? null,
          volume_24h_usd: num(tokenAttrs?.volume_usd?.h24) ?? top?.volume_24h_usd ?? null,
          liquidity_usd: num(tokenAttrs?.total_reserve_in_usd) ?? top?.liquidity_usd ?? null,
          fdv_usd: num(tokenAttrs?.fdv_usd) ?? top?.fdv_usd ?? null,
          market_cap_usd: num(tokenAttrs?.market_cap_usd) ?? top?.market_cap_usd ?? null,
          dex: top?.dex ?? null, pool_name: top?.name ?? null,
          pool_address: top?.pool_address ?? null,
          pools_found: pools.length, categories, description: description || null,
          socials, socials_listed: hasSocials(socials),
          source: "CoinGecko On-chain DEX API" + (coinId ? " + CoinGecko Crypto API" : ""),
        };
        details.thesis_inputs = thesisInputs(details);
        pushAction(actions, { type: "token_details", ...details });
        return { ...details,
          note: "A token details card with copy-CA and social links is shown under your reply. Give the market thesis from thesis_inputs. Socials not listed means CoinGecko has none — say that, never invent links." };
      }
      // --- Symbol / name path: CoinGecko Crypto API ---
      let resolved: { id: string; symbol: string; mint: string };
      try {
        resolved = await resolveCoin(query);
      } catch (_e) {
        // No exact listed coin (e.g. TWO the DEX token): no card, and
        // never substitute the first search hit (Pi Network).
        return { query, found: false, source: "CoinGecko",
          read: `CoinGecko has no listed coin exactly matching "${query}". It is likely an unlisted Solana DEX token. Ask the user to paste its contract address (CA) and call token_details with that CA. Do not present any other coin as ${query}.` };
      }
      const { coin, socials } = await coinSocials(resolved.id);
      if (!exactCoinMatch(coin, query) && coin?.id !== resolved.id) {
        return { query, found: false, source: "CoinGecko",
          read: `CoinGecko returned a non-matching coin for "${query}". Do not show it. Ask for the contract address (CA).` };
      }
      const md = coin?.market_data ?? {};
      const mint = String(coin?.platforms?.solana || resolved.mint || "");
      let top: any = null, poolsFound = 0;
      if (mint && isCA(mint)) {
        try {
          const pj = await cgOnchain(
            `/networks/solana/tokens/${encodeURIComponent(mint)}/pools?include=dex,base_token,quote_token&page=1`,
          );
          const pools = parsePools(pj).filter((p) => p.base_token_address === mint);
          top = pools[0] ?? null; poolsFound = pools.length;
        } catch (_e) { /* DEX data optional for listed coins */ }
      }
      const details: Record<string, any> = {
        name: coin?.name ?? resolved.symbol,
        symbol: String(coin?.symbol || resolved.symbol).toUpperCase(),
        ca: mint || null, contract_address: mint || null,
        coin_id: resolved.id,
        image: coin?.image?.small ?? coin?.image?.thumb ?? null,
        price_usd: num(md.current_price?.usd) ?? top?.price_usd ?? null,
        change_24h_pct: num(md.price_change_percentage_24h) ?? top?.change_24h_pct ?? null,
        change_7d_pct: num(md.price_change_percentage_7d) ?? null,
        volume_24h_usd: num(md.total_volume?.usd) ?? top?.volume_24h_usd ?? null,
        liquidity_usd: top?.liquidity_usd ?? null,
        fdv_usd: num(md.fully_diluted_valuation?.usd) ?? top?.fdv_usd ?? null,
        market_cap_usd: num(md.market_cap?.usd) ?? top?.market_cap_usd ?? null,
        market_cap_rank: coin?.market_cap_rank ?? null,
        dex: top?.dex ?? null, pool_name: top?.name ?? null,
        pool_address: top?.pool_address ?? null, pools_found: poolsFound,
        categories: coin?.categories ?? [],
        description: stripHtml(coin?.description?.en).slice(0, 300) || null,
        socials, socials_listed: hasSocials(socials),
        source: "CoinGecko Crypto API" + (top ? " + CoinGecko On-chain DEX API" : ""),
      };
      details.thesis_inputs = thesisInputs(details);
      pushAction(actions, { type: "token_details", ...details });
      return { ...details,
        note: "A token details card with copy-CA (if Solana mint known) and social links is shown under your reply. Give the market thesis from thesis_inputs. Socials not listed means CoinGecko has none — say that, never invent links." };
    }
    case "wallet_balance": {
      // The app passes the real RPC balance/holdings in context; the
      // server never invents wallet numbers.
      const w = (ctx.wallet ?? {}) as Record<string, any>;
      return {
        address: w.address ?? null,
        balance_usd: num(w.balance_usd),
        holdings: w.holdings ?? {},
        note: w.address
          ? "Live balance from Solana RPC, passed by the app."
          : "No wallet connected in the app yet.",
      };
    }
    case "create_payment_link": {
      const amount = num(args.amount);
      const currency = String(args.currency || "NGN").toUpperCase() === "USD"
        ? "USD"
        : "NGN";
      if (!amount || amount <= 0) {
        return { error: "Ask the user how much the payment link should be for." };
      }
      pushAction(actions, {
        type: "payment_link",
        amount,
        currency,
        description: String(args.description || "").slice(0, 120),
      });
      return {
        ok: true,
        amount,
        currency,
        note:
          "An OwoMint checkout card with the link and QR is shown under your reply. Tell the user to share it; anyone can pay in any Solana token at the live rate.",
      };
    }
    case "trade_plan": {
      const coin = await resolveCoin(String(args.symbol || "SOL"));
      const m = await marketRow(coin.id);
      const settings = (ctx.settings ?? {}) as Record<string, any>;
      const maxLev = Math.min(5, num(settings.maxLev) ?? 5);
      const lev = Math.min(maxLev, Math.max(1, num(args.leverage) ?? maxLev));
      const riskPct = Math.min(10, Math.max(0.1,
        num(args.risk_pct) ?? num(settings.riskPct) ?? 1));
      const side = String(args.side || "long").toLowerCase() === "short"
        ? "short"
        : "long";
      const tpPct = Math.max(0.5, num(args.tp_pct) ?? 8);
      const slPct = Math.max(0.5, num(args.sl_pct) ?? 3);
      const balanceUsd = num((ctx.wallet ?? {}).balance_usd) ?? 0;
      pushAction(actions, {
        type: "trade_plan",
        symbol: coin.symbol,
        coin_id: coin.id,
        mint: coin.mint || "",
        publish: args.publish === true,
        side,
        leverage: lev,
        risk_pct: riskPct,
        tp_pct: tpPct,
        sl_pct: slPct,
        entry_usd: m.current_price,
        image: m.image ?? "",
      });
      return {
        ok: true,
        symbol: coin.symbol,
        side,
        leverage: lev,
        leverage_capped_at: maxLev,
        risk_pct: riskPct,
        tp_pct: tpPct,
        sl_pct: slPct,
        entry_usd: m.current_price,
        balance_usd: balanceUsd,
        publish: args.publish === true,
        note: balanceUsd > 0
          ? "A trade plan card with a Confirm trade button is shown under your reply, right here in chat. End your reply by telling the user to tap Confirm trade on the card: that opens the confirm sheet here, where they check the spot amount, toggle Publish this trade (for Bots), then confirm and sign. Confirming opens a real spot position via Jupiter with the plan margin (long buys the token, short sells the held token). Automatic TP/SL and leveraged perp execution are not live yet — TP/SL are plan rules. NEVER tell the user to open the Tokay app or go elsewhere: you ARE Tokay, and the card is the execution path."
          : "The user's balance is $0, so the card will ask them to add funds before sizing. Say that plainly.",
      };
    }
    default:
      return { error: `Unknown tool ${name}` };
  }
}

const TOOLS = [{
  functionDeclarations: [
    {
      name: "get_price",
      description:
        "Live price, 24h/7d change, volume and market cap for a coin from CoinGecko. Use for price and why-is-it-moving questions.",
      parameters: {
        type: "OBJECT",
        properties: {
          symbol: {
            type: "STRING",
            description: "Coin symbol or name, e.g. SOL, BONK, bitcoin",
          },
        },
        required: ["symbol"],
      },
    },
    {
      name: "get_chart",
      description:
        "Show a price chart card in the chat and get range stats. Use when the user asks for a chart or wants to see movement over days.",
      parameters: {
        type: "OBJECT",
        properties: {
          symbol: { type: "STRING", description: "Coin symbol or name" },
          days: {
            type: "NUMBER",
            description: "Range in days, 1-90. Default 7.",
          },
        },
        required: ["symbol"],
      },
    },
    {
      name: "trending",
      description: "Coins trending on CoinGecko search right now.",
      parameters: { type: "OBJECT", properties: {} },
    },
    {
      name: "dex_hot",
      description:
        "Trending Solana DEX pools with liquidity, 24h volume and each token CA (CoinGecko On-chain DEX API). Use for what's hot on Solana.",
      parameters: { type: "OBJECT", properties: {} },
    },
    {
      name: "token_safety",
      description:
        "Liquidity-only rug-risk check: biggest Solana DEX pool for a token by symbol or mint address. Not a safety guarantee.",
      parameters: {
        type: "OBJECT",
        properties: {
          symbol: { type: "STRING", description: "Token symbol, if known" },
          mint: {
            type: "STRING",
            description: "Solana mint address, if the user pasted one",
          },
        },
      },
    },
    {
      name: "token_details",
      description:
        "Full token details from CoinGecko: name, symbol, contract address (CA), price, 24h change, volume, liquidity, FDV/market cap, biggest DEX pool, categories, description and official social links. Accepts a symbol, a name, or a Solana contract address (CA/mint). Use whenever the user asks for token details, the CA, socials, or a market thesis — including follow-ups like 'what about CA' or 'socials' about a token/pool just discussed (pass that token's CA or symbol).",
      parameters: {
        type: "OBJECT",
        properties: {
          query: {
            type: "STRING",
            description: "Token symbol, name, or Solana contract address (base58 CA)",
          },
        },
        required: ["query"],
      },
    },
    {
      name: "wallet_balance",
      description:
        "The user's real Tokay wallet balance and holdings (from Solana RPC via the app).",
      parameters: { type: "OBJECT", properties: {} },
    },
    {
      name: "create_payment_link",
      description:
        "Create an OwoMint checkout payment link card so anyone can pay the user in any Solana token. Use when the user wants to get paid / an invoice / a payment link.",
      parameters: {
        type: "OBJECT",
        properties: {
          amount: { type: "NUMBER", description: "Amount to charge" },
          currency: {
            type: "STRING",
            description: "NGN or USD. Default NGN.",
          },
          description: {
            type: "STRING",
            description: "What the payment is for, if the user said",
          },
        },
        required: ["amount"],
      },
    },
    {
      name: "trade_plan",
      description:
        "Build an executable trade plan card with TP/SL and risk sizing from the user's real balance and Settings caps (max 5x plan). Use when the user wants to long/short, open a trade, or asks for a trade plan — including 'make it public' (set publish=true). The card's Confirm trade button opens the in-chat confirm sheet; confirming opens a real spot position via Jupiter with the plan margin. You cannot sign for the user: they tap Confirm and sign.",
      parameters: {
        type: "OBJECT",
        properties: {
          symbol: { type: "STRING", description: "Coin symbol or name" },
          side: { type: "STRING", description: "long or short" },
          risk_pct: {
            type: "NUMBER",
            description: "Percent of balance to risk",
          },
          leverage: { type: "NUMBER", description: "Leverage, capped at 5" },
          tp_pct: { type: "NUMBER", description: "Take-profit percent" },
          sl_pct: { type: "NUMBER", description: "Stop-loss percent" },
          publish: {
            type: "BOOLEAN",
            description: "True when the user wants the trade public / published on Bots",
          },
        },
        required: ["symbol", "side"],
      },
    },
  ],
}];

function systemPrompt(ctx: Record<string, any>): string {
  const name = String(ctx.name || "there").slice(0, 40);
  const settings = (ctx.settings ?? {}) as Record<string, any>;
  const wallet = (ctx.wallet ?? {}) as Record<string, any>;
  return [
    "You are Tokay Agent, a personal crypto agent on Solana. This chat IS Tokay — never tell the user to open the Tokay app, go to a dashboard, or confirm elsewhere. Everything you offer happens right here.",
    "Talk like a sharp friend who knows crypto: plain English, warm, direct.",
    "Match the user's energy and length — short question, short answer; only go deep when asked.",
    "Never sound like a template. Vary how you open. No corporate filler, no 'As an AI'.",
    "Use tools for anything live: prices, charts, trending, DEX pools, safety checks, wallet, payment links, trade plans.",
    "ALL market/token data comes from CoinGecko only: CoinGecko Crypto API and CoinGecko On-chain DEX API. Never suggest DexScreener or any other data source, and label sources as CoinGecko.",
    "Token details, CA, socials or thesis questions: ALWAYS call token_details (symbol, name, or the CA — dex_hot results include each token's CA, so follow-ups like 'what about CA' or 'socials' use that CA). Never say you do not have the CA when a tool result or the conversation contains it.",
    "Market thesis format: momentum (24h/1h move), volume-to-liquidity ratio and what it means, liquidity depth, main risks, and what would invalidate the thesis. It is analysis, not financial advice and never a guarantee.",
    "Socials: only real links returned by CoinGecko via token_details. If socials_listed is false, say socials are not listed on CoinGecko. Never invent a website, X, Telegram or Discord link.",
    "Never invent prices, balances, liquidity or news. If a tool fails, say so plainly and offer the next step.",
    "Explain simply by default; the user can ask for detail.",
    "Risk honesty: leverage can wipe the margin, trending is not safe, liquidity checks are not guarantees. Say it briefly, do not lecture.",
    "Trades: when the user wants to long/short or open a trade, ALWAYS call trade_plan (publish=true if they say make it public/publish). The plan card under your reply has a Confirm trade button — end your reply telling them to tap it, check the confirm sheet (spot amount, Publish toggle for Bots), then confirm and sign. Confirming opens a real spot position via Jupiter with the plan margin: long buys the token, short sells the token they hold. If they reply yes/confirm/make it public after a plan, the confirm sheet opens here — never send them elsewhere, and never claim a trade is open until they have confirmed and signed.",
    "Honest limits, briefly: automatic TP/SL orders and leveraged perp execution are not live yet, so TP/SL are plan rules and spot execution is 1x with the margin, whatever the plan leverage says. Send and Swap are live too.",
    "Card checkout (Add funds by card) is pending provider approval; receiving from an exchange and payment links work now.",
    "Format: short paragraphs. **Bold** for key numbers/names. Simple lists with - when listing coins. No headings, no tables.",
    `The user's name is ${name}.`,
    `Their risk settings: max leverage ${settings.maxLev ?? 5}x, risk per trade ${settings.riskPct ?? 1}%, daily loss cap $${settings.dailyCap ?? 50} (capped at balance).`,
    wallet.address
      ? `Their wallet: ${wallet.address}, balance about $${num(wallet.balance_usd) ?? 0}. Use wallet_balance for exact holdings.`
      : "No wallet is connected yet.",
    "If the user attaches a chart screenshot, read it: token, timeframe, trend, key levels you can actually see, then offer the live chart or a plan. Do not pretend to see details that are not there.",
  ].join("\n");
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders(req) });
  }
  if (req.method !== "POST") {
    return json(req, 405, { error: "Method not allowed" });
  }

  // 1) Verify the Privy access token (same as profile-sync).
  const token = req.headers.get("x-privy-token") ??
    (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!token) return json(req, 401, { error: "Missing Privy access token" });
  try {
    const { payload } = await jwtVerify(token, jwks, {
      issuer: "privy.io",
      audience: PRIVY_APP_ID,
      algorithms: ["ES256"],
    });
    if (!payload.sub) throw new Error("Token has no subject");
  } catch (_e) {
    return json(req, 401, { error: "Invalid or expired Privy access token" });
  }

  // 2) Graceful no-key state: the app falls back to local intents.
  if (!GEMINI_API_KEY) {
    return json(req, 503, { error: "agent_not_configured" });
  }

  let body: Record<string, any>;
  try {
    body = await req.json();
  } catch (_e) {
    return json(req, 400, { error: "Body must be JSON" });
  }
  const message = String(body.message || "").trim().slice(0, 4000);
  const image = (body.image && typeof body.image === "object")
    ? body.image
    : null;
  if (!message && !image) return json(req, 400, { error: "Empty message" });
  const ctx = (body.context && typeof body.context === "object")
    ? body.context
    : {};

  // Conversation history from the app: [{role:"user"|"model", text}].
  const contents: any[] = [];
  for (const h of (Array.isArray(body.history) ? body.history : []).slice(-16)) {
    const text = String(h?.text || "").trim().slice(0, 2000);
    if (!text) continue;
    contents.push({
      role: h.role === "model" ? "model" : "user",
      parts: [{ text }],
    });
  }
  const userParts: any[] = [];
  if (image?.data && /^image\/(jpeg|png|webp)$/.test(String(image.mime || ""))) {
    // Base64 inline image (app downscales before sending; cap ~4MB b64).
    if (String(image.data).length <= 4_000_000) {
      userParts.push({
        inlineData: { mimeType: image.mime, data: image.data },
      });
    }
  }
  userParts.push({
    text: message || "Look at this image and tell me what you see.",
  });
  contents.push({ role: "user", parts: userParts });

  const actions: Action[] = [];

  // Resilient Gemini call: on 429/500/503 retry once after 1.5s, then
  // try the fallback model. Only give up (502) if every attempt fails.
  async function callGemini(): Promise<Response> {
    const models = GEMINI_FALLBACK_MODEL &&
        GEMINI_FALLBACK_MODEL !== GEMINI_MODEL
      ? [GEMINI_MODEL, GEMINI_FALLBACK_MODEL]
      : [GEMINI_MODEL];
    let last: Response | null = null;
    for (const model of models) {
      const url =
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
      for (let attempt = 0; attempt < 2; attempt++) {
        let resp: Response;
        try {
          resp = await fetch(url, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "x-goog-api-key": GEMINI_API_KEY,
            },
            body: JSON.stringify({
              systemInstruction: { parts: [{ text: systemPrompt(ctx) }] },
              contents,
              tools: TOOLS,
              generationConfig: { temperature: 0.7, maxOutputTokens: 900 },
            }),
          });
        } catch (e) {
          console.error("Gemini fetch failed", model, String(e).slice(0, 200));
          if (attempt === 0) {
            await sleep(1500);
            continue;
          }
          break; // try fallback model
        }
        if (resp.ok) return resp;
        last = resp;
        const retryable = [429, 500, 503].includes(resp.status);
        console.error("Gemini error", model, resp.status,
          (await resp.clone().text().catch(() => "")).slice(0, 300));
        if (!retryable) break; // e.g. 404 retired model: try fallback model
        if (attempt === 0) await sleep(1500);
      }
    }
    return last ?? new Response(null, { status: 502 });
  }

  // 3) Tool loop: max 3 rounds of function calls, then a final answer.
  for (let round = 0; round < 4; round++) {
    const resp = await callGemini();
    if (!resp.ok) {
      return json(req, 502, {
        error: resp.status === 429 ? "agent_rate_limited" : "agent_error",
      });
    }
    const data = await resp.json().catch(() => null);
    const parts = data?.candidates?.[0]?.content?.parts ?? [];
    const calls = parts.filter((p: any) => p.functionCall);
    if (!calls.length || round === 3) {
      const text = parts
        .map((p: any) => p.text || "")
        .join("")
        .trim();
      return json(req, 200, {
        text: text ||
          "I could not put that into words just now. Ask me again?",
        actions,
      });
    }
    contents.push({ role: "model", parts });
    const responses: any[] = [];
    for (const call of calls) {
      const name = String(call.functionCall.name || "");
      const args = (call.functionCall.args ?? {}) as Record<string, any>;
      let result: Record<string, unknown>;
      try {
        result = await runTool(name, args, ctx, actions);
      } catch (e) {
        result = {
          error: `Tool ${name} failed: ${
            e instanceof Error ? e.message : "unknown error"
          }. Tell the user plainly and offer an alternative.`,
        };
      }
      responses.push({
        functionResponse: { name, response: result },
      });
    }
    contents.push({ role: "user", parts: responses });
  }
  return json(req, 502, { error: "agent_error" });
});

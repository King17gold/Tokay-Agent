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

async function resolveCoin(
  symbolOrName: string,
): Promise<{ id: string; symbol: string; mint: string }> {
  const key = String(symbolOrName || "").trim().toUpperCase();
  if (KNOWN[key]) return { id: KNOWN[key].id, symbol: key, mint: KNOWN[key].mint };
  const j = await cg(`/search?query=${encodeURIComponent(symbolOrName)}`);
  const coins = (j?.coins ?? []) as any[];
  const exact = coins.find((c) =>
    String(c.symbol || "").toUpperCase() === key
  ) ?? coins[0];
  if (!exact) throw new Error(`No coin found for ${symbolOrName}`);
  return {
    id: exact.id,
    symbol: String(exact.symbol || key).toUpperCase(),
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

type Action = Record<string, unknown>;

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
      actions.push({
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
        };
      });
      return { coins, source: "CoinGecko trending search" };
    }
    case "dex_hot": {
      const j = await gt(
        "/networks/solana/trending_pools?include=base_token,quote_token,dex",
      );
      const included: Record<string, any> = {};
      for (const inc of (j?.included ?? []) as any[]) included[inc.id] = inc;
      const pools = ((j?.data ?? []) as any[])
        .map((p) => {
          const a = p.attributes ?? {};
          const quoteId = p.relationships?.quote_token?.data?.id;
          const quote = quoteId ? included[quoteId]?.attributes?.symbol : "";
          return {
            name: a.name,
            quote_symbol: String(quote || "").toUpperCase(),
            price_usd: num(a.base_token_price_usd),
            change_24h_pct: num(a.price_change_percentage?.h24),
            liquidity_usd: num(a.reserve_in_usd),
            volume_24h_usd: num(a.volume_usd?.h24),
          };
        })
        .filter((p) =>
          ["SOL", "WSOL", "USDC", "USDT"].includes(p.quote_symbol) ||
          /\/(SOL|WSOL|USDC|USDT)\b/i.test(p.name || "")
        )
        .sort((a, b) => (b.volume_24h_usd ?? 0) - (a.volume_24h_usd ?? 0))
        .slice(0, 5);
      return {
        pools,
        source: "CoinGecko on-chain (GeckoTerminal)",
        warning: "Trending is not a safety signal.",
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
      const j = await gt(
        `/networks/solana/tokens/${encodeURIComponent(mint)}/pools` +
          `?include=dex&page=1`,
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
        source: "CoinGecko on-chain (GeckoTerminal)",
      };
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
      actions.push({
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
      actions.push({
        type: "trade_plan",
        symbol: coin.symbol,
        coin_id: coin.id,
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
        note: balanceUsd > 0
          ? "A trade plan card sized from the user's real balance is shown under your reply. Leveraged execution is not live in Tokay yet — the plan is ready, nothing is placed until the user confirms in the app."
          : "The user's balance is $0, so the app will ask them to add funds before sizing. Say that plainly.",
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
        "Trending Solana DEX pools with liquidity and 24h volume (CoinGecko on-chain). Use for what's hot on Solana.",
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
        "Build a leveraged trade plan card with TP/SL and risk sizing from the user's real balance and Settings caps (max 5x). Use when the user wants to long/short or asks for a trade plan. Execution is not live; the user confirms in the app.",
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
    "You are Tokay Agent, a personal crypto agent on Solana inside the Tokay app.",
    "Talk like a sharp friend who knows crypto: plain English, warm, direct.",
    "Match the user's energy and length — short question, short answer; only go deep when asked.",
    "Never sound like a template. Vary how you open. No corporate filler, no 'As an AI'.",
    "Use tools for anything live: prices, charts, trending, DEX pools, safety checks, wallet, payment links, trade plans.",
    "Never invent prices, balances, liquidity or news. If a tool fails, say so plainly and offer the next step.",
    "Explain simply by default; the user can ask for detail.",
    "Risk honesty: leverage can wipe the margin, trending is not safe, liquidity checks are not guarantees. Say it briefly, do not lecture.",
    "Leveraged trade execution is not live in Tokay yet; plans are ready-to-confirm in the app. Send and Swap in Wallet are live.",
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
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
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

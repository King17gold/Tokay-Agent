// Tokay Agent — publish-trade Edge Function
//
// Verifies the caller's Privy access token (ES256 JWT, same as
// profile-sync), checks the wallet belongs to that Privy user in
// public.profiles, then inserts the confirmed spot trade into
// public.published_trades with the service role. This is the ONLY write
// path into published_trades: the table has public-read RLS and no
// public write policies, so nobody can publish under someone else's
// name or wallet. Bots reads the table publicly, so a published trade
// appears there with its onchain transaction signature as proof.
//
// Deploy: Supabase dashboard -> Edge Functions -> new function
// "publish-trade", paste this file, and turn OFF "Verify JWT with
// legacy secret" (the Privy token is verified here, not by Supabase
// Auth). SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are auto-injected.
// Optional secret: PRIVY_APP_ID (defaults to the Tokay Agent app below).

import { createRemoteJWKSet, jwtVerify } from "npm:jose@5";

const PRIVY_APP_ID = Deno.env.get("PRIVY_APP_ID") ??
  "cmxo5sip1000i0glahuhojwnq";
const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";

// Privy access tokens: ES256 JWTs, iss "privy.io", aud = Privy app ID,
// sub = Privy user DID. Keys: https://auth.privy.io/api/v1/apps/<appId>/jwks.json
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

const SOLANA_ADDRESS_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const TX_SIGNATURE_RE = /^[1-9A-HJ-NP-Za-km-z]{64,88}$/;
const TOKEN_RE = /^[A-Z0-9]{2,15}$/;

// Accept every side spelling the app has sent: deployed builds
// expected buy/sell, the app plan speaks long/short. Normalize to
// the schema value (published_trades.side check: 'long'|'short').
function normalizeSide(v: unknown): "long" | "short" | null {
  const s = String(v ?? "").trim().toLowerCase();
  if (s === "long" || s === "buy") return "long";
  if (s === "short" || s === "sell") return "short";
  return null;
}

function num(v: unknown): number | null {
  const n = typeof v === "number" ? v : parseFloat(String(v ?? ""));
  return Number.isFinite(n) ? n : null;
}

async function rest(
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  return await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    ...init,
    headers: {
      apikey: SERVICE_ROLE_KEY,
      Authorization: `Bearer ${SERVICE_ROLE_KEY}`,
      "Content-Type": "application/json",
      ...(init.headers ?? {}),
    },
  });
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders(req) });
  }
  if (req.method !== "POST") {
    return json(req, 405, { error: "Method not allowed" });
  }
  if (!SUPABASE_URL || !SERVICE_ROLE_KEY) {
    return json(req, 500, { error: "Server is not configured" });
  }

  // 1) Verify the Privy access token.
  const token = req.headers.get("x-privy-token") ??
    (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!token) return json(req, 401, { error: "Missing Privy access token" });

  let privyUserId: string;
  try {
    const { payload } = await jwtVerify(token, jwks, {
      issuer: "privy.io",
      audience: PRIVY_APP_ID,
      algorithms: ["ES256"],
    });
    if (!payload.sub) throw new Error("Token has no subject");
    privyUserId = payload.sub;
  } catch (_e) {
    return json(req, 401, { error: "Invalid or expired Privy access token" });
  }

  // 2) Validate the trade payload. Spot execution is 1x; the plan's
  //    leverage is a sizing rule, so leverage is capped at the app max
  //    and the app sends 1 for spot trades.
  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch (_e) {
    return json(req, 400, { error: "Body must be JSON" });
  }
  // Accept every address alias the app has ever sent (wallet_address is
  // canonical; older builds/deploys used wallet/address/user.wallet and
  // mismatches surfaced as "Missing or invalid address").
  const userObj = (body.user && typeof body.user === "object")
    ? body.user as Record<string, unknown> : {};
  const walletAddress = String(
    body.wallet_address ?? body.wallet ?? body.address ??
      userObj.wallet_address ?? userObj.wallet ?? userObj.address ?? "",
  ).trim();
  const tokenSymbol = String(body.token ?? "").trim().toUpperCase();
  const side = normalizeSide(body.side ?? body.direction);
  const leverage = num(body.leverage) ?? 1;
  const entryPrice = num(body.entry_price);
  const tpPct = num(body.tp_pct);
  const slPct = num(body.sl_pct);
  const txSignature = String(body.tx_signature ?? "").trim();

  if (!SOLANA_ADDRESS_RE.test(walletAddress)) {
    return json(req, 400, { error: "Missing or invalid address" });
  }
  if (!TOKEN_RE.test(tokenSymbol)) {
    return json(req, 400, { error: "Invalid token symbol" });
  }
  if (!side) {
    return json(req, 400, { error: "Side must be long, short, buy or sell" });
  }
  if (!(leverage > 0) || leverage > 5) {
    return json(req, 400, { error: "Leverage must be between 0 and 5" });
  }
  if (entryPrice == null || !(entryPrice > 0)) {
    return json(req, 400, { error: "Entry price must be positive" });
  }
  if (
    (tpPct != null && (tpPct < 0 || tpPct > 1000)) ||
    (slPct != null && (slPct < 0 || slPct > 1000))
  ) {
    return json(req, 400, { error: "TP/SL percent out of range" });
  }
  if (!TX_SIGNATURE_RE.test(txSignature)) {
    return json(req, 400, {
      error: "A confirmed transaction signature is required to publish",
    });
  }

  // 3) Ownership: the wallet must belong to this Privy user. The
  //    profile row is the link (created by profile-sync on sign-in).
  const profileRes = await rest(
    `profiles?select=wallet_address,privy_user_id,payment_id&wallet_address=eq.${
      encodeURIComponent(walletAddress)
    }&limit=1`,
  );
  if (!profileRes.ok) {
    return json(req, 502, { error: "Profile lookup failed" });
  }
  const profiles = await profileRes.json() as Array<{
    wallet_address: string;
    privy_user_id: string | null;
    payment_id: string | null;
  }>;
  const profile = profiles[0];
  if (!profile) {
    return json(req, 409, {
      error: "Profile not synced yet. Open Settings once, then publish again.",
    });
  }
  if (!profile.privy_user_id || profile.privy_user_id !== privyUserId) {
    return json(req, 403, {
      error: "That wallet is not linked to your account",
    });
  }

  // 4) Idempotency: one published row per transaction. Re-publishing
  //    your own confirmed trade returns the existing row; claiming
  //    someone else's transaction is refused.
  const existingRes = await rest(
    `published_trades?select=*&tx_signature=eq.${
      encodeURIComponent(txSignature)
    }&limit=1`,
  );
  if (!existingRes.ok) {
    return json(req, 502, { error: "Published-trades lookup failed" });
  }
  const existing = await existingRes.json() as Array<
    Record<string, unknown>
  >;
  if (existing[0]) {
    if (existing[0].wallet_address === walletAddress) {
      return json(req, 200, { ok: true, trade: existing[0], duplicate: true });
    }
    return json(req, 409, {
      error: "That transaction is already published by another wallet",
    });
  }

  // 5) Insert with the service role. Bots reads this publicly.
  const row = {
    wallet_address: walletAddress,
    token: tokenSymbol,
    side,
    leverage,
    entry_price: entryPrice,
    tp_pct: tpPct,
    sl_pct: slPct,
    tx_signature: txSignature,
    status: "open",
  };
  const insert = await rest("published_trades", {
    method: "POST",
    headers: { Prefer: "return=representation" },
    body: JSON.stringify(row),
  });
  if (!insert.ok) {
    const detail = await insert.text().catch(() => "");
    if (insert.status === 409 || detail.includes("tx_signature")) {
      return json(req, 409, {
        error: "That transaction is already published",
      });
    }
    return json(req, 502, { error: "Publish failed" });
  }
  const saved = await insert.json().catch(() => [row]);
  return json(req, 200, {
    ok: true,
    trade: Array.isArray(saved) ? saved[0] : saved,
  });
});

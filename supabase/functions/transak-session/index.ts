// Tokay Agent — transak-session Edge Function (scaffold, not deployed)
//
// Transak's widget no longer accepts plain query-param URLs: a partner
// backend must refresh an access token and create a single-use widget
// session, then hand the returned widgetUrl to the app for the iframe.
// This function does that server-side so the Transak secret never reaches
// the browser.
//
// Flow:
//   1. Verify the caller's Privy access token (same as profile-sync).
//   2. POST {TRANSAK_API_BASE}/partners/api/v2/refresh-token
//      header: api-secret, body: { apiKey }  -> accessToken
//   3. POST {TRANSAK_GATEWAY_BASE}/api/v2/auth/session
//      headers: access-token, x-api-key, body: { widgetParams }
//      -> data.widgetUrl
//   4. Return { widgetUrl } to the app.
//
// Deploy (when Transak partner/KYB approval exists):
//   Supabase dashboard -> Edge Functions -> new function "transak-session",
//   paste this file, turn OFF "Verify JWT with legacy secret" (the Privy
//   token is verified here). Then set secrets:
//     TRANSAK_API_KEY, TRANSAK_API_SECRET
//     optional: TRANSAK_API_BASE, TRANSAK_GATEWAY_BASE,
//               TRANSAK_REFERRER_DOMAIN, PRIVY_APP_ID
//   Finally set CONFIG.TRANSAK_API_KEY (public key) and
//   CONFIG.TRANSAK_SESSION_ENABLED=true in index.html.
// Verify endpoint paths/bases against current Transak partner docs for
// your environment (staging vs production) before deploying.

import { createRemoteJWKSet, jwtVerify } from "npm:jose@5";

const PRIVY_APP_ID = Deno.env.get("PRIVY_APP_ID") ??
  "cmxo5sip1000i0glahuhojwnq";
const TRANSAK_API_KEY = Deno.env.get("TRANSAK_API_KEY") ?? "";
const TRANSAK_API_SECRET = Deno.env.get("TRANSAK_API_SECRET") ?? "";
const TRANSAK_API_BASE = Deno.env.get("TRANSAK_API_BASE") ??
  "https://api.transak.com";
const TRANSAK_GATEWAY_BASE = Deno.env.get("TRANSAK_GATEWAY_BASE") ??
  "https://api-gateway.transak.com";
const REFERRER_DOMAIN = Deno.env.get("TRANSAK_REFERRER_DOMAIN") ??
  "king17gold.github.io";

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

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders(req) });
  }
  if (req.method !== "POST") {
    return json(req, 405, { error: "Method not allowed" });
  }
  if (!TRANSAK_API_KEY || !TRANSAK_API_SECRET) {
    return json(req, 503, { error: "Transak is not configured yet" });
  }

  // 1) Verify the Privy access token.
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

  // 2) Validate the request.
  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch (_e) {
    return json(req, 400, { error: "Body must be JSON" });
  }
  const walletAddress = typeof body.wallet_address === "string"
    ? body.wallet_address.trim()
    : "";
  const fiatAmount = Number(body.fiat_amount);
  const fiatCurrency = typeof body.fiat_currency === "string"
    ? body.fiat_currency.toUpperCase().slice(0, 3)
    : "USD";
  const paymentMethod = body.payment_method === "bank_transfer"
    ? "bank_transfer"
    : "credit_debit_card";
  if (!SOLANA_ADDRESS_RE.test(walletAddress)) {
    return json(req, 400, { error: "Invalid wallet address" });
  }
  if (!isFinite(fiatAmount) || fiatAmount < 5 || fiatAmount > 10000) {
    return json(req, 400, { error: "Invalid amount" });
  }

  try {
    // 3) Refresh the Transak partner access token.
    const refresh = await fetch(
      `${TRANSAK_API_BASE}/partners/api/v2/refresh-token`,
      {
        method: "POST",
        headers: {
          "api-secret": TRANSAK_API_SECRET,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ apiKey: TRANSAK_API_KEY }),
      },
    );
    const refreshData = await refresh.json().catch(() => ({}));
    const accessToken = refreshData?.data?.accessToken ??
      refreshData?.accessToken;
    if (!refresh.ok || !accessToken) {
      return json(req, 502, { error: "Could not reach Transak" });
    }

    // 4) Create a single-use widget session.
    const session = await fetch(
      `${TRANSAK_GATEWAY_BASE}/api/v2/auth/session`,
      {
        method: "POST",
        headers: {
          "access-token": accessToken,
          "x-api-key": TRANSAK_API_KEY,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          widgetParams: {
            apiKey: TRANSAK_API_KEY,
            referrerDomain: REFERRER_DOMAIN,
            cryptoCurrencyCode: "SOL",
            network: "solana",
            walletAddress,
            disableWalletAddressForm: true,
            fiatAmount,
            fiatCurrency,
            paymentMethod,
            themeColor: "00B14F",
          },
        }),
      },
    );
    const sessionData = await session.json().catch(() => ({}));
    const widgetUrl = sessionData?.data?.widgetUrl ?? sessionData?.widgetUrl;
    if (!session.ok || !widgetUrl) {
      return json(req, 502, { error: "Could not start Transak checkout" });
    }
    return json(req, 200, { widgetUrl });
  } catch (_e) {
    return json(req, 502, { error: "Could not reach Transak" });
  }
});

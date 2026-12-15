// Tokay Agent — profile-sync Edge Function
//
// Verifies the caller's Privy access token (ES256 JWT) against Privy's
// per-app JWKS, then upserts the caller's profile row with the service
// role. This is the ONLY write path into public.profiles: the table has
// public-read RLS and no public write policies, so a payment ID can never
// be remapped by an unauthenticated caller.
//
// Deploy: Supabase dashboard -> Edge Functions -> new function
// "profile-sync", paste this file, and turn OFF "Verify JWT with legacy
// secret" (the Privy token is verified here, not by Supabase Auth).
// SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are auto-injected by Supabase.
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

const PAYMENT_ID_RE = /^[a-z0-9_]{3,24}$/;
const SOLANA_ADDRESS_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

function cleanText(v: unknown, max: number): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim().slice(0, max);
  return t.length ? t : null;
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

  // 2) Validate the profile payload.
  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch (_e) {
    return json(req, 400, { error: "Body must be JSON" });
  }
  const walletAddress = cleanText(body.wallet_address, 64) ?? "";
  const paymentId = (cleanText(body.payment_id, 24) ?? "").toLowerCase()
    .replace(/^@/, "");
  if (!SOLANA_ADDRESS_RE.test(walletAddress)) {
    return json(req, 400, { error: "Invalid wallet address" });
  }
  if (!PAYMENT_ID_RE.test(paymentId)) {
    return json(req, 400, {
      error:
        "Payment ID must be 3-24 characters: lowercase letters, numbers or underscore",
    });
  }
  const settings = (body.settings && typeof body.settings === "object" &&
      !Array.isArray(body.settings))
    ? body.settings
    : {};

  // 3) Ownership checks: a wallet row or payment ID that already belongs
  //    to a different Privy user can never be taken over.
  const lookup = await rest(
    `profiles?select=wallet_address,payment_id,privy_user_id&or=(wallet_address.eq.${
      encodeURIComponent(walletAddress)
    },payment_id.eq.${encodeURIComponent(paymentId)},privy_user_id.eq.${
      encodeURIComponent(privyUserId)
    })`,
  );
  if (!lookup.ok) {
    return json(req, 502, { error: "Profile lookup failed" });
  }
  const existing = await lookup.json() as Array<{
    wallet_address: string;
    payment_id: string;
    privy_user_id: string | null;
  }>;
  for (const row of existing) {
    if (row.privy_user_id && row.privy_user_id !== privyUserId) {
      if (row.payment_id === paymentId) {
        return json(req, 409, { error: "That payment ID is taken" });
      }
      return json(req, 409, {
        error: "That wallet is linked to another account",
      });
    }
    if (
      row.wallet_address !== walletAddress &&
      row.privy_user_id === privyUserId
    ) {
      // Same Privy user, new wallet address: the old row keeps the old
      // wallet as its key, so remove it before inserting the new one.
      await rest(
        `profiles?wallet_address=eq.${encodeURIComponent(row.wallet_address)}`,
        { method: "DELETE" },
      );
    }
  }

  // 4) Upsert by wallet_address with the service role.
  const row = {
    wallet_address: walletAddress,
    payment_id: paymentId,
    privy_user_id: privyUserId,
    name: cleanText(body.name, 80),
    nickname: cleanText(body.nickname, 40),
    bio: cleanText(body.bio, 280),
    x_handle: cleanText(body.x_handle, 40),
    settings,
    updated_at: new Date().toISOString(),
  };
  const upsert = await rest("profiles?on_conflict=wallet_address", {
    method: "POST",
    headers: { Prefer: "resolution=merge-duplicates,return=representation" },
    body: JSON.stringify(row),
  });
  if (!upsert.ok) {
    const detail = await upsert.text().catch(() => "");
    if (detail.includes("profiles_payment_id_key") || upsert.status === 409) {
      return json(req, 409, { error: "That payment ID is taken" });
    }
    return json(req, 502, { error: "Profile save failed" });
  }
  const saved = await upsert.json().catch(() => [row]);
  return json(req, 200, { ok: true, profile: Array.isArray(saved) ? saved[0] : saved });
});

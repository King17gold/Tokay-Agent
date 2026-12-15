-- Tokay Agent — Supabase schema
-- Paste this whole block once in the Supabase SQL editor
-- (project: Tokay Agent, org: hackaton).
--
-- Security model:
--   * Public READ only (payment ID lookup: @id -> wallet).
--   * No public insert/update/delete policies. All writes go through the
--     profile-sync Edge Function, which verifies the Privy access token
--     first and then writes with the service role server-side.
--   * Emails are never stored here (they stay in Privy).

create table if not exists public.profiles (
  wallet_address text primary key,
  payment_id text unique not null
    check (payment_id ~ '^[a-z0-9_]{3,24}$'),
  privy_user_id text unique,
  name text,
  nickname text,
  bio text,
  x_handle text,
  settings jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- If profiles already existed without privy_user_id, add it.
alter table public.profiles
  add column if not exists privy_user_id text;
create unique index if not exists profiles_privy_user_id_key
  on public.profiles (privy_user_id)
  where privy_user_id is not null;

create table if not exists public.published_trades (
  id uuid primary key default gen_random_uuid(),
  wallet_address text references public.profiles(wallet_address),
  token text not null,
  side text check (side in ('long','short')),
  leverage numeric,
  entry_price numeric,
  tp_pct numeric,
  sl_pct numeric,
  tx_signature text,
  status text not null default 'open',
  created_at timestamptz not null default now()
);

create table if not exists public.copy_links (
  copier_wallet text references public.profiles(wallet_address),
  publisher_wallet text references public.profiles(wallet_address),
  max_amount_usd numeric,
  stop_loss_pct numeric,
  active boolean not null default true,
  created_at timestamptz not null default now(),
  primary key (copier_wallet, publisher_wallet)
);

-- One published row per onchain transaction (publish-trade Edge
-- Function also checks this; the index makes it race-proof).
create unique index if not exists published_trades_tx_signature_key
  on public.published_trades (tx_signature)
  where tx_signature is not null;

alter table public.profiles enable row level security;
alter table public.published_trades enable row level security;
alter table public.copy_links enable row level security;

-- Payment ID lookup must be public: anyone can resolve @id -> wallet.
-- (drop-then-create so re-running this file is safe)
drop policy if exists "profiles readable" on public.profiles;
create policy "profiles readable" on public.profiles
  for select using (true);

drop policy if exists "trades readable" on public.published_trades;
create policy "trades readable" on public.published_trades
  for select using (true);

-- copy_links: no public policies. Reads/writes go through Edge Functions
-- with the service role only.

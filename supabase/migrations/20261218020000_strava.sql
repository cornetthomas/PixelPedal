-- PixelPedal: Strava connections (one per user).
-- Holds Strava OAuth tokens, so browsers get no access at all: no grants and no policies for anon or authenticated.
-- Only PixelPedal's server routes read and write it, with the service role key (which bypasses row level security).

create table if not exists public.strava_connections (
  user_id       uuid primary key references auth.users (id) on delete cascade,
  athlete_id    bigint,
  athlete_name  text,
  access_token  text not null,
  refresh_token text not null,
  expires_at    bigint not null,             -- unix seconds; access tokens last 6 hours
  auto_upload   boolean not null default false,
  updated_at    timestamptz not null default now()
);

alter table public.strava_connections enable row level security;
revoke all on public.strava_connections from anon, authenticated;
-- the service role skips row level security, but this project grants no table rights by default: give them explicitly
grant select, insert, update, delete on public.strava_connections to service_role;

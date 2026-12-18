-- PixelPedal: accounts and ride storage.
-- Run this once in your Supabase project (SQL editor, or `supabase db push`).
-- Every row belongs to one user; row level security lets users read and write only their own rows.

-- ---------------------------------------------------------------------------
-- profiles: per-user settings
-- ---------------------------------------------------------------------------
create table if not exists public.profiles (
  user_id    uuid primary key default auth.uid() references auth.users (id) on delete cascade,
  ftp        integer not null default 200 check (ftp between 50 and 600),
  updated_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- world_state: where the rider is in the world, and total world distance
-- ---------------------------------------------------------------------------
create table if not exists public.world_state (
  user_id    uuid primary key default auth.uid() references auth.users (id) on delete cascade,
  position   double precision not null default 0,
  total_km   double precision not null default 0,
  updated_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- rides: one summary per ride (the ride log)
-- `summary` holds the full ride object the app writes; the columns next to it
-- are copies of the fields worth sorting or filtering on.
-- ---------------------------------------------------------------------------
create table if not exists public.rides (
  user_id       uuid not null default auth.uid() references auth.users (id) on delete cascade,
  id            text not null check (id ~ '^[0-9A-Za-z_-]{1,40}$'),
  started_at    timestamptz not null,
  ended_at      timestamptz,
  moving_time_s integer,
  distance_km   double precision,
  avg_power     integer,
  demo          boolean not null default false,
  summary       jsonb not null,
  created_at    timestamptz not null default now(),
  primary key (user_id, id)
);
create index if not exists rides_user_started on public.rides (user_id, started_at desc);

-- ---------------------------------------------------------------------------
-- ride_samples: every second of a ride (power, cadence, HR, speed, grade, target)
-- Kept apart from `rides` so loading the ride log stays small.
-- ---------------------------------------------------------------------------
create table if not exists public.ride_samples (
  user_id uuid not null default auth.uid(),
  ride_id text not null,
  samples jsonb not null default '[]'::jsonb,
  primary key (user_id, ride_id),
  foreign key (user_id, ride_id) references public.rides (user_id, id) on delete cascade
);

-- ---------------------------------------------------------------------------
-- API access: signed-in users only (newer Supabase projects grant nothing by default).
-- Row level security below still limits each user to their own rows.
-- ---------------------------------------------------------------------------
revoke all on public.profiles, public.world_state, public.rides, public.ride_samples from anon;
grant select, insert, update, delete on public.profiles, public.world_state, public.rides, public.ride_samples to authenticated;
-- the server (service role key: Strava uploads read rides and save the Strava link) also needs explicit rights here
grant select, insert, update, delete on public.profiles, public.world_state, public.rides, public.ride_samples to service_role;

-- ---------------------------------------------------------------------------
-- Row level security
-- ---------------------------------------------------------------------------
alter table public.profiles     enable row level security;
alter table public.world_state  enable row level security;
alter table public.rides        enable row level security;
alter table public.ride_samples enable row level security;

drop policy if exists "own profile" on public.profiles;
create policy "own profile" on public.profiles
  for all to authenticated using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));

drop policy if exists "own world" on public.world_state;
create policy "own world" on public.world_state
  for all to authenticated using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));

drop policy if exists "own rides" on public.rides;
create policy "own rides" on public.rides
  for all to authenticated using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));

drop policy if exists "own samples" on public.ride_samples;
create policy "own samples" on public.ride_samples
  for all to authenticated using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));

-- ---------------------------------------------------------------------------
-- save_ride: write a ride, its samples and the world position in one transaction,
-- so a failed save never leaves a ride without samples or a stale world.
-- Runs as the caller (security invoker), so the policies above still apply.
-- Saving the same ride id again replaces it.
-- ---------------------------------------------------------------------------
create or replace function public.save_ride(ride jsonb, samples jsonb default '[]'::jsonb, world jsonb default null)
returns void
language plpgsql
security invoker
set search_path = ''
as $$
declare
  uid uuid := auth.uid();
begin
  if uid is null then
    raise exception 'not signed in';
  end if;

  insert into public.rides (user_id, id, started_at, ended_at, moving_time_s, distance_km, avg_power, demo, summary)
  values (
    uid,
    ride ->> 'id',
    (ride ->> 'start')::timestamptz,
    (ride ->> 'end')::timestamptz,
    (ride ->> 'movingTimeS')::integer,
    (ride ->> 'distanceKm')::double precision,
    (ride ->> 'avgPower')::integer,
    coalesce((ride ->> 'demo')::boolean, false),
    ride
  )
  on conflict (user_id, id) do update set
    started_at    = excluded.started_at,
    ended_at      = excluded.ended_at,
    moving_time_s = excluded.moving_time_s,
    distance_km   = excluded.distance_km,
    avg_power     = excluded.avg_power,
    demo          = excluded.demo,
    summary       = excluded.summary;

  insert into public.ride_samples (user_id, ride_id, samples)
  values (uid, ride ->> 'id', coalesce(samples, '[]'::jsonb))
  on conflict (user_id, ride_id) do update set samples = excluded.samples;

  if world is not null then
    insert into public.world_state (user_id, position, total_km, updated_at)
    values (uid, coalesce((world ->> 'position')::double precision, 0), coalesce((world ->> 'totalKm')::double precision, 0), now())
    on conflict (user_id) do update set
      position = excluded.position, total_km = excluded.total_km, updated_at = now();
  end if;
end;
$$;

revoke all on function public.save_ride(jsonb, jsonb, jsonb) from public, anon;
grant execute on function public.save_ride(jsonb, jsonb, jsonb) to authenticated;

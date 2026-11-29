-- 👍/👎 baholar: rating — to'liq matn, sum_rating — annotatsiya.
alter table public.requests
  add column if not exists rating smallint check (rating in (-1, 1)),
  add column if not exists sum_rating smallint check (sum_rating in (-1, 1)),
  add column if not exists rated_at timestamptz;

alter function public.admin_stats() rename to admin_stats_base;
revoke all on function public.admin_stats_base() from public, anon, authenticated;

create or replace function public.admin_stats()
returns jsonb language sql stable security definer set search_path = public as $$
  with b as (
    select (date_trunc('day', now() at time zone 'Asia/Tashkent') at time zone 'Asia/Tashkent') as today
  )
  select admin_stats_base() || jsonb_build_object('ratings', (
    select jsonb_build_object(
      'up', count(*) filter (where rating = 1),
      'down', count(*) filter (where rating = -1),
      'sum_up', count(*) filter (where sum_rating = 1),
      'sum_down', count(*) filter (where sum_rating = -1),
      'up_today', count(*) filter (where rating = 1 and rated_at >= b.today),
      'down_today', count(*) filter (where rating = -1 and rated_at >= b.today),
      'sum_up_today', count(*) filter (where sum_rating = 1 and rated_at >= b.today),
      'sum_down_today', count(*) filter (where sum_rating = -1 and rated_at >= b.today))
    from requests, b));
$$;
revoke all on function public.admin_stats() from public, anon, authenticated;

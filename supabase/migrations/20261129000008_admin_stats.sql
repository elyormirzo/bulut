-- Admin statistikasi (/stats buyrug'i). Faqat service_role chaqiradi.
alter table public.users add column if not exists is_admin boolean not null default false;

create or replace function public.admin_stats()
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  with b as (
    select (date_trunc('day', now() at time zone 'Asia/Tashkent') at time zone 'Asia/Tashkent') as today
  ),
  per as (
    select r.telegram_id,
           count(*) filter (where r.status = 'done') as done_all,
           count(*) filter (where r.status = 'done' and r.created_at >= b.today) as done_today,
           count(*) as all_req,
           max(r.created_at) as last_at
    from requests r, b group by r.telegram_id
  )
  select jsonb_build_object(
    'users_total', (select count(*) from users),
    'users_new_today', (select count(*) from users, b where created_at >= b.today),
    'active_today', (select count(distinct telegram_id) from requests, b where created_at >= b.today),
    'active_7d', (select count(distinct telegram_id) from requests where created_at >= now() - interval '7 days'),
    'req_today', (select count(*) from requests, b where created_at >= b.today),
    'done_today', (select count(*) from requests, b where created_at >= b.today and status = 'done'),
    'fail_today', (select count(*) from requests, b where created_at >= b.today and status in ('failed','quota')),
    'req_total', (select count(*) from requests),
    'done_total', (select count(*) from requests where status = 'done'),
    'minutes_total', (select coalesce(round(sum(duration_sec) / 60.0), 0) from requests where status = 'done'),
    'by_type', (select coalesce(jsonb_object_agg(media_type, n), '{}'::jsonb)
                from (select media_type, count(*) n from requests where status = 'done' group by 1) t),
    'daily', (select coalesce(jsonb_agg(d order by d.day desc), '[]'::jsonb) from (
              select g.day::date as day,
                     (select count(distinct r.telegram_id) from requests r
                       where (r.created_at at time zone 'Asia/Tashkent')::date = g.day::date) as users,
                     (select count(*) from requests r
                       where (r.created_at at time zone 'Asia/Tashkent')::date = g.day::date and r.status = 'done') as done,
                     (select count(*) from users u
                       where (u.created_at at time zone 'Asia/Tashkent')::date = g.day::date) as new_users
              from generate_series((now() at time zone 'Asia/Tashkent')::date - 13,
                                   (now() at time zone 'Asia/Tashkent')::date, interval '1 day') g(day)) d),
    'top', (select coalesce(jsonb_agg(t order by t.done_all desc, t.last_at desc), '[]'::jsonb) from (
              select u.telegram_id, u.username, u.first_name, coalesce(p.done_all, 0) done_all,
                     coalesce(p.done_today, 0) done_today, p.last_at, u.created_at
              from users u left join per p on p.telegram_id = u.telegram_id
              order by coalesce(p.done_all, 0) desc, p.last_at desc nulls last
              limit 30) t)
  );
$$;
revoke all on function public.admin_stats() from public, anon, authenticated;
-- Admin: update public.users set is_admin = true where telegram_id = <ID>;

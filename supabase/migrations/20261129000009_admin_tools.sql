-- Admin vositalari: hammaga xabar (broadcast), xato ogohlantirishlari, kunlik hisobot (pg_cron).

alter table public.users add column if not exists blocked_at timestamptz; -- botni bloklagan (403)

create table if not exists public.broadcasts (
  id bigint generated always as identity primary key,
  created_at timestamptz not null default now(),
  admin_chat bigint not null,
  src_chat bigint,          -- nusxa olinadigan xabar (rasm, video, matn — istalgani)
  src_message_id bigint,
  text text,                -- yoki oddiy matn
  status text not null default 'draft', -- draft | sending | done | cancelled
  cursor bigint not null default 0,     -- oxirgi yuborilgan telegram_id
  total int,
  sent int not null default 0,
  failed int not null default 0,
  blocked int not null default 0,
  finished_at timestamptz
);
alter table public.broadcasts enable row level security;

create table if not exists public.alerts (
  kind text primary key,
  sent_at timestamptz not null
);
alter table public.alerts enable row level security;

-- Ogohlantirishni ko'pi bilan har p_cooldown_min daqiqada bir marta yuborish (atomar).
create or replace function public.should_alert(p_kind text, p_cooldown_min int)
returns boolean language sql volatile security definer set search_path = public as $$
  with up as (
    insert into alerts (kind, sent_at) values (p_kind, now())
    on conflict (kind) do update set sent_at = now()
      where alerts.sent_at < now() - make_interval(mins => p_cooldown_min)
    returning 1
  )
  select exists (select 1 from up);
$$;
revoke all on function public.should_alert(text, int) from public, anon, authenticated;

-- Cron kaliti faqat bazada turadi (kodda ham, chatda ham yo'q).
create schema if not exists private;
revoke all on schema private from public, anon, authenticated;
create table if not exists private.app_secrets (name text primary key, value text not null);
insert into private.app_secrets (name, value)
  values ('cron_key', encode(extensions.gen_random_bytes(32), 'hex'))
  on conflict (name) do nothing;

create or replace function public.check_cron_key(p_key text)
returns boolean language sql stable security definer set search_path = public, private as $$
  select exists (select 1 from private.app_secrets where name = 'cron_key' and value = p_key);
$$;
revoke all on function public.check_cron_key(text) from public, anon, authenticated;

create extension if not exists pg_net;
create extension if not exists pg_cron;

-- Har kuni ~21:00 (Toshkent, UTC+5) kunlik hisobot.
select cron.schedule('matnqil-daily-report', '57 15 * * *', $cron$
  select net.http_post(
    url := 'https://mdkqeknigvfoeegpykxr.supabase.co/functions/v1/telegram-webhook?report=1',
    headers := jsonb_build_object('x-cron-key', (select value from private.app_secrets where name = 'cron_key')),
    body := '{}'::jsonb
  );
$cron$);

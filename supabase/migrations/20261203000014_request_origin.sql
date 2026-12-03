alter table public.requests add column if not exists origin jsonb;
comment on column public.requests.origin is 'Material manbai: forward qilingan Telegram kanal/guruh (nomi, vaqti) yoki YouTube kanali';

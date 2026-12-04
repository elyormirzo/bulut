alter table public.users add column if not exists pending_origin jsonb, add column if not exists pending_origin_at timestamptz;
comment on column public.users.pending_origin is 'Katta (20 MB+) forward qilingan videoning manbai: /katta orqali yuklanganda shu so''rovga ulanadi';

-- Mini App (docs/) orqali yuklangan ovoz fayllari: telefon videodan ovozni ajratib, shu yerga yuklaydi.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('uploads', 'uploads', false, 52428800, array['audio/ogg'])
on conflict (id) do update set file_size_limit = excluded.file_size_limit, allowed_mime_types = excluded.allowed_mime_types;

-- Yuklangan-u, ishlanmay qolgan eski fayllar (kunlik hisobot paytida o'chiriladi).
create or replace function public.old_uploads()
returns setof text language sql stable security definer set search_path = '' as $$
  select name from storage.objects
  where bucket_id = 'uploads' and created_at < now() - interval '1 day'
  limit 1000;
$$;
revoke all on function public.old_uploads() from public, anon, authenticated;

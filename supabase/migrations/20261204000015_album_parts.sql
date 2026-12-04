create table if not exists public.album_parts (
  chat_id bigint not null,
  media_group_id text not null,
  message_id bigint not null,
  file_id text not null,
  mime_type text,
  caption text,
  created_at timestamptz not null default now(),
  primary key (chat_id, message_id)
);
create index if not exists album_parts_group_idx on public.album_parts (chat_id, media_group_id);
alter table public.album_parts enable row level security;
comment on table public.album_parts is 'Albom (bir postdagi bir nechta rasm) qismlari: bir necha soniya yig''ilib, bitta so''rov bo''lib ishlanadi';

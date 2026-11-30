-- Videoda ekranda ko'ringan yozuvlar (sarlavha, manzil, ismlar) — annotatsiya uchun bir marta o'qiladi.
alter table public.requests add column if not exists screen_text text;

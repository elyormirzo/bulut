// Telegram Bot API uchun yupqa yordamchi funksiyalar.

const TOKEN = Deno.env.get("TELEGRAM_BOT_TOKEN") ?? "";
// O'z serverimiz (Local Bot API, 2 GB gacha fayl) ulangan bo'lsa, so'rovlar o'sha orqali boradi.
const API_BASE = (Deno.env.get("TELEGRAM_API_BASE") || "https://api.telegram.org").replace(/\/+$/, "");
const API = `${API_BASE}/bot${TOKEN}`;
/** VPS'dagi yordamchi xizmat (ovoz ajratish); bo'sh bo'lsa — oddiy (bulutli) Bot API rejimi. */
export const WORKER_URL = (Deno.env.get("WORKER_URL") ?? "").replace(/\/+$/, "");

export const MAX_MESSAGE = 4096;
export const CLOUD_MAX_BYTES = 20 * 1024 * 1024; // oddiy Bot API getFile cheklovi
export const MAX_DOWNLOAD_BYTES = WORKER_URL ? 2000 * 1024 * 1024 : CLOUD_MAX_BYTES;

export class TelegramError extends Error {
  constructor(public method: string, public code: number, description: string) {
    super(`Telegram ${method} ${code}: ${description}`);
  }
}

// deno-lint-ignore no-explicit-any
export async function tg<R = any>(method: string, payload: Record<string, unknown> = {}): Promise<R> {
  const res = await fetch(`${API}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => ({}));
  if (!data.ok) throw new TelegramError(method, data.error_code ?? res.status, data.description ?? "unknown");
  return data.result as R;
}

export function sendMessage(chatId: number, text: string, replyTo?: number, parseMode?: "HTML") {
  return tg<{ message_id: number }>("sendMessage", {
    chat_id: chatId,
    text,
    ...(parseMode ? { parse_mode: parseMode } : {}),
    link_preview_options: { is_disabled: true },
    ...(replyTo ? { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } } : {}),
  });
}

export interface InlineButton {
  text: string;
  callback_data: string;
}

export function inlineKeyboard(...rows: InlineButton[][]) {
  return { inline_keyboard: rows };
}

export async function editMessage(chatId: number, messageId: number, text: string, replyMarkup?: unknown,
  parseMode?: "HTML") {
  const pm = parseMode ? { parse_mode: parseMode } : {};
  try {
    await tg("editMessageText", {
      chat_id: chatId,
      message_id: messageId,
      text,
      ...pm,
      link_preview_options: { is_disabled: true },
      ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
    });
  } catch (e) {
    // Xabarni tahrirlab bo'lmasa (o'chirilgan va h.k.), yangisini yuboramiz.
    if (e instanceof TelegramError && /not modified/.test(e.message)) return;
    await tg("sendMessage", {
      chat_id: chatId,
      text,
      ...pm,
      link_preview_options: { is_disabled: true },
      ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
    });
  }
}

/** Matnni HTML uchun xavfsiz qiladi va **ibora** ni <b>ibora</b> ga aylantiradi. */
export function boldHtml(text: string): string {
  const esc = text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return esc.replace(/\*\*([^*\n][^*]*?)\*\*/g, "<b>$1</b>").replace(/\*\*/g, "");
}

/** **…** belgilarini olib tashlaydi (oddiy matn/fayl uchun). */
export function stripBold(text: string): string {
  return text.replace(/\*\*/g, "");
}

/** Tugmalarni olib tashlaydi (matnga tegmaydi). */
export function removeKeyboard(chatId: number, messageId: number) {
  return tg("editMessageReplyMarkup", { chat_id: chatId, message_id: messageId }).catch(() => {});
}

export function answerCallback(id: string, text?: string) {
  return tg("answerCallbackQuery", { callback_query_id: id, ...(text ? { text } : {}) }).catch(() => {});
}

export async function sendTextDocument(
  chatId: number,
  filename: string,
  content: string,
  caption: string,
  replyTo?: number,
  mime = "text/plain;charset=utf-8",
) {
  const form = new FormData();
  form.append("chat_id", String(chatId));
  form.append("caption", caption);
  if (replyTo) {
    form.append("reply_parameters", JSON.stringify({ message_id: replyTo, allow_sending_without_reply: true }));
  }
  form.append("document", new Blob([content], { type: mime }), filename);
  const res = await fetch(`${API}/sendDocument`, { method: "POST", body: form });
  const data = await res.json().catch(() => ({}));
  if (!data.ok) throw new TelegramError("sendDocument", data.error_code ?? res.status, data.description ?? "unknown");
}

export async function downloadFile(fileId: string): Promise<Uint8Array> {
  if (WORKER_URL) {
    // Local Bot API faylni VPS diskida saqlaydi — yordamchi xizmat orqali olamiz.
    const res = await fetch(`${WORKER_URL}/file?file_id=${encodeURIComponent(fileId)}`, {
      headers: { "x-bulut-key": await workerKey() },
    });
    if (!res.ok) throw new Error(`Faylni yuklab bo'lmadi (worker): ${res.status} ${(await res.text()).slice(0, 200)}`);
    return new Uint8Array(await res.arrayBuffer());
  }
  const file = await tg<{ file_path?: string; file_size?: number }>("getFile", { file_id: fileId });
  if (!file.file_path) throw new Error("getFile: file_path yo'q");
  const res = await fetch(`https://api.telegram.org/file/bot${TOKEN}/${file.file_path}`);
  if (!res.ok) throw new Error(`Faylni yuklab bo'lmadi: ${res.status}`);
  return new Uint8Array(await res.arrayBuffer());
}

/** Matnni Telegram cheklovi bo'yicha bo'laklarga bo'ladi (iloji boricha qator/so'z chegarasida). */
export function splitText(text: string, size = MAX_MESSAGE - 96): string[] {
  const chunks: string[] = [];
  let rest = text.trim();
  while (rest.length > size) {
    let cut = rest.lastIndexOf("\n", size);
    if (cut < size * 0.5) cut = rest.lastIndexOf(" ", size);
    if (cut < size * 0.5) cut = size;
    chunks.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) chunks.push(rest);
  return chunks;
}

async function hmacRaw(key: Uint8Array, msg: string): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey("raw", key as BufferSource, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(msg)));
}

export interface WebAppUser {
  id: number;
  username?: string;
  first_name?: string;
  last_name?: string;
  language_code?: string;
}

/**
 * Mini App'dan kelgan initData'ni tekshiradi (Telegram imzosi + 24 soatlik muddat).
 * https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app
 */
export async function validateInitData(initData: string, maxAgeSec = 24 * 3600): Promise<WebAppUser | null> {
  if (!initData || initData.length > 4096) return null;
  const params = new URLSearchParams(initData);
  const hash = params.get("hash");
  if (!hash) return null;
  params.delete("hash");
  const check = [...params.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`).join("\n");
  const secret = await hmacRaw(new TextEncoder().encode("WebAppData"), TOKEN);
  const sig = Array.from(await hmacRaw(secret, check), (b) => b.toString(16).padStart(2, "0")).join("");
  if (!safeEqual(sig, hash)) return null;
  const authDate = Number(params.get("auth_date"));
  if (!authDate || Date.now() / 1000 - authDate > maxAgeSec) return null;
  try {
    const user = JSON.parse(params.get("user") ?? "");
    return typeof user?.id === "number" ? user : null;
  } catch {
    return null;
  }
}

async function hmacHex(label: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(TOKEN),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(label));
  return Array.from(new Uint8Array(sig), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Webhook secret_token: bot tokenidan HMAC orqali hosil qilinadi, alohida secret kerak emas. */
export function webhookSecret(): Promise<string> {
  return hmacHex("bulut-telegram-webhook-v1");
}

/** Funksiya o'zini-o'zi chaqirishi (uzun yozuv qismlari) uchun ichki kalit. */
export function internalSecret(): Promise<string> {
  return hmacHex("bulut-internal-step-v1");
}

/** VPS'dagi yordamchi xizmat kaliti (u ham bot tokenidan xuddi shunday hisoblaydi). */
export function workerKey(): Promise<string> {
  return hmacHex("bulut-worker-v1");
}

export function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

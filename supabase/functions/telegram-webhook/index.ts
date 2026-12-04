// MatnQil — Bulut (@matnqil_bot) Telegram webhook.
//
//   POST /telegram-webhook            Telegram update (X-Telegram-Bot-Api-Secret-Token tekshiriladi)
//   GET  /telegram-webhook?setup=1    setWebhook + bot buyruqlarini o'rnatadi (idempotent)
//
// Telegram'ga darhol 200 qaytariladi, transkripsiya EdgeRuntime.waitUntil bilan fonda bajariladi.

import { createClient } from "npm:@supabase/supabase-js@2.57.4";
import { isScript, T, TS } from "./texts.ts";
import {
  answerCallback,
  boldHtml,
  CLOUD_MAX_BYTES,
  stripBold,
  TelegramError,
  validateInitData,
  type WebAppUser,
  downloadFile,
  editMessage,
  inlineKeyboard,
  MAX_DOWNLOAD_BYTES,
  MAX_MESSAGE,
  internalSecret,
  safeEqual,
  sendMessage,
  sendTextDocument,
  splitText,
  tg,
  webhookSecret,
} from "./telegram.ts";
import {
  BusyError,
  deleteGeminiFile,
  diagnose,
  diagnoseYoutube,
  diagnoseYoutubeClip,
  NO_SPEECH,
  IMAGE_DESC,
  type Kind,
  type Origin,
  readImages,
  readScreenText,
  type Script,
  summarize,
  TimeoutError,
  transcribe,
  uploadToGemini,
  withOrigin,
} from "./gemini.ts";
import { downloadAudio, prepareAudio } from "./worker.ts";
import { toCyrillic } from "./translit.ts";
import { parseSegments, type Segment, toPlainText, toSrt, toTimestampedText } from "./subtitles.ts";

const DAILY_LIMIT = Number(Deno.env.get("DAILY_LIMIT") ?? 20);
// Bo'laklab ishlash tufayli uzun yozuvlar ham qabul qilinadi (fayl baribir 20 MB gacha).
const MAX_DURATION_SEC = Number(Deno.env.get("MAX_DURATION_SEC") ?? 3 * 60 * 60);
// Shundan uzun yozuv (yoki davomiyligi noma'lum YouTube) bo'laklab ishlanadi.
const LONG_SEC = Number(Deno.env.get("LONG_SEC") ?? 9 * 60);
// Bitta qism uzunligi (soniya): bir chaqiruvda ~2,5 daqiqaga sig'ishi kerak.
const CHUNK_SEC = Number(Deno.env.get("CHUNK_SEC") ?? 8 * 60);
const MAX_INLINE_CHUNKS = 3; // bundan uzun matn .txt fayl bo'lib boradi
// Supabase bepul tarifida funksiya ~150 s ishlaydi; javobni yuborishga vaqt qoldiramiz.
const GEMINI_BUDGET_MS = Number(Deno.env.get("GEMINI_BUDGET_MS") ?? 115_000);

// Katta fayllar uchun Mini App (GitHub Pages, docs/ papkasi).
const WEBAPP_URL = Deno.env.get("WEBAPP_URL") ?? "https://elyormirzo.github.io/bulut/";
const UPLOAD_MAX_BYTES = 50 * 1024 * 1024; // Storage bepul tarif cheklovi (16 kbit/s opus ≈ 7 soat)

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const db = createClient(SUPABASE_URL, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false },
});

// deno-lint-ignore no-explicit-any
type Msg = any;

// Supabase Edge Runtime global (lokal type-check uchun ham).
declare const EdgeRuntime: { waitUntil(p: Promise<unknown>): void };

interface Media {
  kind: "voice" | "video_note" | "audio" | "video" | "document" | "youtube" | "photo";
  fileId: string;
  url?: string; // YouTube havolasi (fayl o'rniga)
  fileSize?: number;
  duration?: number;
  mimeType: string;
  isVideo: boolean;
}

Deno.serve(async (req) => {
  const url = new URL(req.url);

  if (req.method === "GET" && url.searchParams.has("setup")) {
    return json(await setup());
  }
  if (req.method === "GET" && url.searchParams.has("diag")) {
    // vaqtinchalik: qaysi Gemini modellari ishlashini va YouTube o'qilishini ko'rish uchun
    const yt = url.searchParams.get("yt");
    const from = url.searchParams.get("from");
    // Annotatsiyani qayta sinash (saqlanmaydi): faqat kalit bilan.
    const sumId = Number(url.searchParams.get("sum"));
    if (sumId) {
      const { data: ok } = await db.rpc("check_cron_key", { p_key: req.headers.get("x-cron-key") ?? "" });
      if (!ok) return new Response("forbidden", { status: 401 });
      const { data: r } = await db.from("requests").select("id, transcript, media_type, mime_type, screen_text, origin, source_url")
        .eq("id", sumId).maybeSingle();
      if (!r?.transcript) return json({ error: "topilmadi" });
      const kind = kindOf(r);
      const script: Script = url.searchParams.get("s") === "latn" ? "latn" : "cyrl";
      const t0 = Date.now();
      try {
        const out = await summarize(r.transcript, Date.now() + 100_000, kind, script, r.screen_text ?? "");
        const text = withOrigin(script === "cyrl" ? toCyrillic(out.text, "all") : out.text, kind, script, await originFor(r));
        return json({ ms: Date.now() - t0, model: out.model, text });
      } catch (e) {
        return json({ ms: Date.now() - t0, error: String(e).slice(0, 400) });
      }
    }
    const scr = url.searchParams.get("screen");
    if (scr && /^[A-Za-z0-9_-]{11}$/.test(scr)) {
      const t0 = Date.now();
      try {
        const text = await readScreenText({ url: `https://www.youtube.com/watch?v=${scr}` }, "video/*", Date.now() + 90_000,
          Number(url.searchParams.get("dur")) || null);
        return json({ ms: Date.now() - t0, text });
      } catch (e) {
        return json({ ms: Date.now() - t0, error: String(e).slice(0, 400) });
      }
    }
    if (yt && from) return json(await diagnoseYoutubeClip(yt, Number(from), Number(url.searchParams.get("to"))));
    return json(yt ? await diagnoseYoutube(yt) : await diagnose(url.searchParams.get("m")?.split(",")));
  }
  // Mini App (katta fayl) so'rovlari: CORS bilan.
  if (url.searchParams.has("webapp")) {
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    if (req.method === "POST") return await handleWebApp(url.searchParams.get("webapp") ?? "", req);
  }
  if (req.method !== "POST") return new Response("MatnQil — Bulut", { status: 200 });

  // Uzun yozuvning navbatdagi qismi: funksiya o'zini-o'zi chaqiradi (har chaqiruvga yangi vaqt).
  if (url.searchParams.has("step")) {
    if (!safeEqual(req.headers.get("x-internal-secret") ?? "", await internalSecret())) {
      return new Response("forbidden", { status: 401 });
    }
    const id = Number(url.searchParams.get("step"));
    EdgeRuntime.waitUntil(runStep(id).catch((e) => console.error(`step ${id}`, e)));
    return new Response("ok");
  }

  // Hammaga xabar yuborishning navbatdagi bo'lagi (o'zini-o'zi chaqiradi).
  if (url.searchParams.has("bcast")) {
    if (!safeEqual(req.headers.get("x-internal-secret") ?? "", await internalSecret())) {
      return new Response("forbidden", { status: 401 });
    }
    const id = Number(url.searchParams.get("bcast"));
    EdgeRuntime.waitUntil(runBroadcast(id).catch((e) => console.error(`bcast ${id}`, e)));
    return new Response("ok");
  }

  // Kunlik hisobot: pg_cron chaqiradi, kalit faqat bazada saqlanadi.
  if (url.searchParams.has("report")) {
    const { data: ok } = await db.rpc("check_cron_key", { p_key: req.headers.get("x-cron-key") ?? "" });
    if (!ok) return new Response("forbidden", { status: 401 });
    EdgeRuntime.waitUntil(sendDailyReport().catch((e) => console.error("report", e)));
    return new Response("ok");
  }

  const got = req.headers.get("x-telegram-bot-api-secret-token") ?? "";
  if (!safeEqual(got, await webhookSecret())) return new Response("forbidden", { status: 401 });

  const update = await req.json().catch(() => null);
  if (update?.message) {
    EdgeRuntime.waitUntil(
      handleMessage(update.update_id, update.message).catch((e) => console.error("handleMessage", e)),
    );
  } else if (update?.callback_query) {
    EdgeRuntime.waitUntil(handleCallback(update.callback_query).catch((e) => console.error("handleCallback", e)));
  }
  return new Response("ok");
});

async function setup() {
  const webhookUrl = `${SUPABASE_URL}/functions/v1/telegram-webhook`;
  await tg("setWebhook", {
    url: webhookUrl,
    secret_token: await webhookSecret(),
    allowed_updates: ["message", "callback_query"],
    max_connections: 20,
  });
  await tg("setMyCommands", {
    commands: [
      { command: "start", description: "Boshlash" },
      { command: "help", description: "Yordam va cheklovlar" },
      { command: "limit", description: "Bugungi limit" },
      { command: "katta", description: "Katta fayl (20 MB dan ortiq)" },
      { command: "yozuv", description: "Kirill yoki lotin yozuvi" },
    ],
  });
  await tg("setMyShortDescription", {
    short_description: "O'zbekcha ovozli xabar, audio va videoni matnga aylantiraman.",
  });
  await tg("setMyDescription", {
    description:
      "MatnQil — Bulut: ovozli xabar, video-doira, audio yoki video yuboring, men uni o'zbekcha matnga aylantirib beraman. bulut.uz",
  });
  const info = await tg("getWebhookInfo");
  return { ok: true, url: info.url, pending_update_count: info.pending_update_count, last_error_message: info.last_error_message ?? null };
}

async function handleMessage(updateId: number, msg: Msg) {
  // Hozircha faqat shaxsiy chat. Guruhlar — keyingi bosqich.
  if (msg.chat?.type !== "private" || !msg.from || msg.from.is_bot) return;
  const chatId: number = msg.chat.id;

  const command = typeof msg.text === "string" ? msg.text.trim().split(/[\s@]/)[0].toLowerCase() : "";
  if (command === "/start") {
    await upsertUser(msg.from);
    return void await sendMessage(chatId, T.start(msg.from.first_name ?? "do'stim", DAILY_LIMIT, maxMb()));
  }
  if (command === "/help") {
    return void await sendMessage(chatId, T.help(DAILY_LIMIT, Math.round(MAX_DURATION_SEC / 60), maxMb()));
  }
  if (command === "/limit") {
    const { data, error } = await db.rpc("daily_usage", { p_telegram_id: msg.from.id });
    if (error) throw error;
    return void await sendMessage(chatId, T.limit(data ?? 0, DAILY_LIMIT));
  }

  if (command === "/katta") {
    return void await tg("sendMessage", { chat_id: chatId, text: T.katta, reply_markup: webAppKeyboard() });
  }

  if (command === "/stats") {
    // Faqat admin uchun; boshqalarga buyruq yo'qdek javob beramiz.
    if (!await isAdmin(msg.from.id)) return void await sendMessage(chatId, T.unsupported);
    const { data, error } = await db.rpc("admin_stats");
    if (error) throw error;
    const text = statsText(data);
    return void await deliver(chatId, (await sendMessage(chatId, "⏳")).message_id, msg.message_id, text, undefined, "stats");
  }

  if (command === "/broadcast") {
    if (!await isAdmin(msg.from.id)) return void await sendMessage(chatId, T.unsupported);
    return await startBroadcast(chatId, msg);
  }

  if (command === "/yozuv") {
    await upsertUser(msg.from);
    const cur = await userScript(msg.from.id);
    return void await tg("sendMessage", {
      chat_id: chatId,
      text: T.scriptAsk(cur),
      reply_markup: inlineKeyboard([
        { text: "Кирилл", callback_data: "script:cyrl" },
        { text: "Lotin", callback_data: "script:latn" },
      ]),
    });
  }

  const media = extractMedia(msg);
  if (!media) return void await sendMessage(chatId, T.unsupported);

  if (media.fileSize && media.fileSize > MAX_DOWNLOAD_BYTES) {
    const mb = (media.fileSize / 1024 / 1024).toFixed(1);
    // O'z serverimiz yo'q bo'lsa — Mini App orqali (telefon ovozni ajratib yuboradi).
    if (!WORKER_URL_SET && media.kind !== "photo") {
      // Kanal posti bo'lsa — manbasini eslab qolamiz: /katta orqali yuklanganda annotatsiyaga qo'shiladi.
      const origin = forwardOrigin(msg);
      if (origin) {
        await upsertUser(msg.from);
        await db.from("users").update({ pending_origin: origin, pending_origin_at: new Date().toISOString() })
          .eq("telegram_id", msg.from.id).then(() => {}, (e) => console.warn("pending_origin", e));
      }
      return void await tg("sendMessage", {
        chat_id: chatId, text: T.tooBigWebApp(mb), reply_markup: webAppKeyboard(),
        reply_parameters: { message_id: msg.message_id, allow_sending_without_reply: true },
      });
    }
    return void await sendMessage(chatId, T.tooBig(mb, maxMb()), msg.message_id);
  }
  if (media.duration && media.duration > MAX_DURATION_SEC) {
    return void await sendMessage(chatId, T.tooLong(Math.round(MAX_DURATION_SEC / 60)), msg.message_id);
  }

  // Albom (bir postdagi bir nechta rasm): barchasi bitta so'rov bo'lib ishlanadi.
  if (media.kind === "photo" && msg.media_group_id) return await handleAlbumPart(updateId, msg, media);

  const { data: start, error } = await db.rpc("start_request", {
    p_update_id: updateId,
    p_user: msg.from,
    p_chat_id: chatId,
    p_message_id: msg.message_id,
    p_media_type: media.kind,
    p_mime_type: media.mimeType,
    p_file_size: media.fileSize ?? null,
    p_duration: media.duration ?? null,
    p_daily_limit: DAILY_LIMIT,
  });
  if (error) throw error;
  if (!start.ok) {
    if (start.reason === "limit") await sendMessage(chatId, T.limitReached(DAILY_LIMIT), msg.message_id);
    return; // duplicate — Telegram qayta yuborgan update
  }
  const requestId: number = start.id;
  const origin = forwardOrigin(msg);
  if (origin) await db.from("requests").update({ origin }).eq("id", requestId).then(() => {}, (e) => console.warn("origin", e));
  const script: Script = isScript(start.script) ? start.script : "cyrl";

  const deadline = Date.now() + GEMINI_BUDGET_MS;
  const status = await sendMessage(chatId,
    media.url ? T.processingYt : media.kind === "photo" ? T.processingPhoto : T.processing, msg.message_id);
  tg("sendChatAction", { chat_id: chatId, action: "typing" }).catch(() => {});

  // Rasm yoki rasmli post: rasmdagi yozuv + post matni.
  if (media.kind === "photo") {
    return await handlePhoto(requestId, chatId, status.message_id, msg.message_id,
      [{ fileId: media.fileId, mimeType: media.mimeType }], String(msg.caption ?? ""), script);
  }

  // Uzun yozuv (yoki YouTube) — bo'laklab, navbat bilan.
  if (media.url || (media.duration ?? 0) > LONG_SEC || (media.fileSize ?? 0) > CLOUD_MAX_BYTES) {
    return await startLongJob(requestId, chatId, status.message_id, media, script);
  }

  try {
    const bytes = media.url ? { url: media.url } : await downloadFile(media.fileId);
    if (bytes instanceof Uint8Array && bytes.length > MAX_DOWNLOAD_BYTES) {
      await editMessage(chatId, status.message_id, T.tooBig((bytes.length / 1024 / 1024).toFixed(1), maxMb()));
      return await finish(requestId, "failed", { error: "too_big" });
    }
    // YouTube uchun Telegram file_id yo'q; havolani saqlaymiz.
    const source = media.url ? { file_id: null, source_url: media.url } : { file_id: media.fileId };

    // Asosiy yo'l: vaqt belgili bo'laklar (bitta so'rov) -> [00:15] matn; .srt keyin shu bo'laklardan.
    const first = await transcribe(bytes, media.mimeType, media.isVideo, deadline, "segments", script);
    const segs = fixSegs(parseSegments(first.text, media.duration), script);

    if (segs && segs.length === 0) {
      await editMessage(chatId, status.message_id, T.noSpeech);
      return await finish(requestId, "no_speech", { model: first.model });
    }

    if (segs) {
      const plain = toPlainText(segs);
      // Avval saqlaymiz, keyin yuboramiz: tugma bosilganda yozuv tayyor bo'lsin.
      await finish(requestId, "done", {
        model: first.model, text_length: plain.length, ...source, transcript: plain, segments: segs,
      });
      await deliver(chatId, status.message_id, msg.message_id, toTimestampedText(segs), resultKeyboard(requestId, true, script));
      return;
    }

    // Zaxira: JSON buzuq kelsa, oddiy matn rejimida qayta so'raymiz (vaqt belgilarisiz).
    console.warn(`request ${requestId}: segment JSON buzuq, oddiy matnga o'tildi`);
    const r2 = await transcribe(bytes, media.mimeType, media.isVideo, deadline, "text", script);
    const { model } = r2;
    const text = script === "cyrl" ? toCyrillic(r2.text, "mixed") : r2.text;
    if (text.includes(NO_SPEECH) && text.replace(NO_SPEECH, "").trim().length < 5) {
      await editMessage(chatId, status.message_id, T.noSpeech);
      return await finish(requestId, "no_speech", { model });
    }
    await finish(requestId, "done", { model, text_length: text.length, ...source, transcript: text });
    await deliver(chatId, status.message_id, msg.message_id, text, resultKeyboard(requestId, false, script));
  } catch (e) {
    console.error(`request ${requestId}`, e);
    const busy = e instanceof BusyError;
    const text = media.url
      ? (e instanceof TimeoutError ? T.ytTimeout : busy ? T.busy : T.ytFailed)
      : (busy ? T.busy : T.failed);
    await editMessage(chatId, status.message_id, text).catch(() => {});
    await finish(requestId, busy ? "quota" : "failed", { error: String(e).slice(0, 1000) });
  }
}

/** Rasm: yozuvlarni o'qiydi (yozuv bo'lmasa tavsif), post matnini qo'shadi; annotatsiya tugmasi bilan yuboradi. */
async function handlePhoto(requestId: number, chatId: number, statusId: number, replyTo: number,
  images: { fileId: string; mimeType: string }[], captionRaw: string, script: Script) {
  try {
    const files = [];
    for (const im of images) files.push({ bytes: await downloadFile(im.fileId), mimeType: im.mimeType });
    const r = await readImages(files, Date.now() + GEMINI_BUDGET_MS, script);
    let img = r.text.trim();
    let desc = "";
    if (images.length > 1) {
      // Albom: tavsiflar har bir rasm qismi ichida qoladi.
      img = img.split(IMAGE_DESC).join(TS[script].photoDesc.replace(/^\S+\s/, "").replace(/:$/, "") + ":");
      if (script === "cyrl") img = img.replace(/— (\d+)-rasm —/g, "— $1-расм —");
    } else {
      const at = img.indexOf(IMAGE_DESC);
      if (at >= 0) {
        desc = img.slice(at + IMAGE_DESC.length).replace(/^[\s:\-—]+/, "").trim();
        img = img.slice(0, at).trim();
      }
      if (script === "cyrl" && desc) desc = toCyrillic(desc, "all");
    }
    const caption = captionRaw.trim();
    if (!img && !desc && !caption) {
      await editMessage(chatId, statusId, T.noText);
      return await finish(requestId, "no_speech", { model: r.model });
    }
    // Annotatsiya uchun saqlanadigan matn (model uchun belgilar bilan).
    const transcript = [
      img && `Rasmdagi yozuvlar:\n${img}`,
      desc && `Rasm tavsifi:\n${desc}`,
      caption && `Post matni:\n${caption}`,
    ].filter(Boolean).join("\n\n");
    await finish(requestId, "done", {
      model: r.model, text_length: transcript.length, file_id: images[0].fileId, transcript, screen_text: "",
    });
    const shown = [
      img && `${images.length > 1 ? TS[script].albumText(images.length) : TS[script].photoText}\n${img}`,
      desc && `${TS[script].photoDesc}\n${desc}`,
      caption && `${TS[script].captionText}\n${caption}`,
    ].filter(Boolean).join("\n\n");
    await deliver(chatId, statusId, replyTo, shown, resultKeyboard(requestId, false, script));
  } catch (e) {
    console.error(`photo ${requestId}`, e);
    const busy = e instanceof BusyError;
    await editMessage(chatId, statusId, busy ? T.busy : T.failed).catch(() => {});
    await finish(requestId, busy ? "quota" : "failed", { error: String(e).slice(0, 1000) });
  }
}

const ALBUM_WAIT_MS = 3_500; // albomning qolgan rasmlari kelib ulgurishi uchun

/**
 * Albomning bitta rasmi: saqlab qo'yamiz, biroz kutamiz; eng birinchi rasm (kichik message_id) — “yetakchi” —
 * hammasini yig'ib bitta so'rov qiladi, qolganlari jim chiqib ketadi.
 */
async function handleAlbumPart(updateId: number, msg: Msg, media: Media) {
  const chatId: number = msg.chat.id;
  const gid = String(msg.media_group_id);
  const { error: insErr } = await db.from("album_parts").upsert({
    chat_id: chatId, media_group_id: gid, message_id: msg.message_id, file_id: media.fileId, mime_type: media.mimeType,
    caption: msg.caption ?? null,
  }, { onConflict: "chat_id,message_id", ignoreDuplicates: true });
  if (insErr) throw insErr;
  await new Promise((r) => setTimeout(r, ALBUM_WAIT_MS));
  const { data: parts, error } = await db.from("album_parts").select("message_id, file_id, mime_type, caption")
    .eq("chat_id", chatId).eq("media_group_id", gid).order("message_id").limit(10);
  if (error) throw error;
  if (!parts?.length || parts[0].message_id !== msg.message_id) return; // yetakchi emas

  const { data: start, error: sErr } = await db.rpc("start_request", {
    p_update_id: updateId, p_user: msg.from, p_chat_id: chatId, p_message_id: msg.message_id,
    p_media_type: "photo", p_mime_type: media.mimeType, p_file_size: null, p_duration: null, p_daily_limit: DAILY_LIMIT,
  });
  if (sErr) throw sErr;
  if (!start.ok) {
    if (start.reason === "limit") await sendMessage(chatId, T.limitReached(DAILY_LIMIT), msg.message_id);
    return;
  }
  const requestId: number = start.id;
  const origin = forwardOrigin(msg);
  if (origin) await db.from("requests").update({ origin }).eq("id", requestId).then(() => {}, (e) => console.warn("origin", e));
  const script: Script = isScript(start.script) ? start.script : "cyrl";
  const status = await sendMessage(chatId, T.processingAlbum(parts.length), msg.message_id);
  tg("sendChatAction", { chat_id: chatId, action: "typing" }).catch(() => {});
  const caption = parts.map((p) => String(p.caption ?? "").trim()).filter(Boolean).join("\n\n");
  try {
    await handlePhoto(requestId, chatId, status.message_id, msg.message_id,
      parts.map((p) => ({ fileId: p.file_id, mimeType: p.mime_type ?? "image/jpeg" })), caption, script);
  } finally {
    await db.from("album_parts").delete().eq("chat_id", chatId).eq("media_group_id", gid);
  }
}

/** So'rov turidan annotatsiya turi. */
// deno-lint-ignore no-explicit-any
function kindOf(r: any): Kind {
  if (r.media_type === "photo") return "photo";
  const v = r.media_type === "video" || r.media_type === "video_note" || r.media_type === "youtube" ||
    (r.mime_type ?? "").startsWith("video/");
  return v ? "video" : "audio";
}

// ───────────────────────── Mini App: katta fayl (telefon ovozni ajratib yuklaydi) ─────────────────────────

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "content-type, x-tg-init-data",
  "access-control-allow-methods": "POST, OPTIONS",
};
const WORKER_URL_SET = MAX_DOWNLOAD_BYTES > CLOUD_MAX_BYTES;

function webAppKeyboard() {
  return { inline_keyboard: [[{ text: T.kattaButton, web_app: { url: WEBAPP_URL } }]] };
}

function wj(data: Record<string, unknown>, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { ...CORS, "content-type": "application/json" } });
}

/** check → upload (imzolangan yuklash manzili) → done (ishni boshlash). */
async function handleWebApp(action: string, req: Request): Promise<Response> {
  try {
    const user = await validateInitData(req.headers.get("x-tg-init-data") ?? "");
    if (!user) return wj({ ok: false, message: "Sahifani bot ichidan qayta oching (/katta)." }, 401);
    const body = await req.json().catch(() => ({}));
    const duration = Number(body.duration) > 0 ? Number(body.duration) : null;

    if (action === "check" || action === "upload") {
      if (duration && duration > MAX_DURATION_SEC) {
        return wj({ ok: false, message: `Yozuv juda uzun. ${Math.round(MAX_DURATION_SEC / 60)} daqiqagacha qabul qilaman.` });
      }
      const { data: used } = await db.rpc("daily_usage", { p_telegram_id: user.id });
      if ((used ?? 0) >= DAILY_LIMIT) return wj({ ok: false, message: `Bugungi limit tugadi (${DAILY_LIMIT} ta so'rov).` });
      if (action === "check") return wj({ ok: true });
      const size = Number(body.size);
      if (!(size > 0) || size > UPLOAD_MAX_BYTES) return wj({ ok: false, message: "Ajratilgan ovoz juda katta." });
      const path = `${user.id}/${crypto.randomUUID()}.ogg`;
      const { data, error } = await db.storage.from("uploads").createSignedUploadUrl(path);
      if (error || !data) throw error ?? new Error("signed url");
      return wj({ ok: true, url: data.signedUrl, path });
    }

    if (action === "done") {
      const path = String(body.path ?? "");
      const m = path.match(new RegExp(`^${user.id}/([0-9a-f-]{36})\\.ogg$`));
      if (!m) return wj({ ok: false, message: "Noto'g'ri so'rov." }, 400);
      const kind = body.kind === "audio" ? "audio" : "video";
      const { data: start, error } = await db.rpc("start_request", {
        p_update_id: -Number.parseInt(m[1].replace(/-/g, "").slice(0, 13), 16), // takroriy “done” dan himoya
        p_user: user,
        p_chat_id: user.id,
        p_message_id: null,
        p_media_type: kind,
        p_mime_type: "audio/ogg",
        p_file_size: null,
        p_duration: duration ? Math.round(duration) : null,
        p_daily_limit: DAILY_LIMIT,
      });
      if (error) throw error;
      if (!start.ok) {
        if (start.reason === "limit") return wj({ ok: false, message: `Bugungi limit tugadi (${DAILY_LIMIT} ta so'rov).` });
        return wj({ ok: true }); // allaqachon boshlangan
      }
      const script: Script = isScript(start.script) ? start.script : "cyrl";
      await attachPendingOrigin(user.id, start.id).catch((e) => console.warn("attach origin", e));
      EdgeRuntime.waitUntil(startUploadJob(start.id, user, path, kind, duration, script, String(body.name ?? ""))
        .catch((e) => console.error(`upload ${start.id}`, e)));
      return wj({ ok: true });
    }
    return wj({ ok: false, message: "unknown" }, 404);
  } catch (e) {
    console.error(`webapp ${action}`, e);
    return wj({ ok: false, message: "Serverda xato. Birozdan keyin qayta urinib ko'ring." }, 500);
  }
}

async function startUploadJob(requestId: number, user: WebAppUser, path: string, kind: "video" | "audio",
  duration: number | null, script: Script, name: string) {
  const chatId = user.id;
  const status = await sendMessage(chatId, T.uploadReceived(name.slice(0, 100)));
  try {
    const { data: blob, error } = await db.storage.from("uploads").download(path);
    if (error || !blob) throw error ?? new Error("storage: fayl topilmadi");
    const up = await uploadToGemini(new Uint8Array(await blob.arrayBuffer()), "audio/ogg");
    const job: Job = {
      src: { uri: up.uri, mimeType: "audio/ogg", geminiName: up.name }, isVideo: false, kind, script,
      duration, next: 0, parts: 0, attempts: 0, statusId: status.message_id,
    };
    await db.from("requests").update({ job, segments: [] }).eq("id", requestId);
    await editMessage(chatId, status.message_id, T.longStart(duration ? Math.ceil(duration / CHUNK_SEC) : null));
    await triggerStep(requestId);
  } catch (e) {
    console.error(`upload ${requestId}`, e);
    const busy = e instanceof BusyError;
    await editMessage(chatId, status.message_id, busy ? T.busy : T.failed).catch(() => {});
    await finish(requestId, busy ? "quota" : "failed", { error: String(e).slice(0, 1000) });
  } finally {
    await db.storage.from("uploads").remove([path]).catch(() => {});
  }
}

const PENDING_ORIGIN_MIN = 60;

/** Katta video forward qilinganda eslab qolingan kanal manbasini /katta so'roviga ulaydi (1 soat ichida). */
async function attachPendingOrigin(telegramId: number, requestId: number) {
  const { data: u } = await db.from("users").select("pending_origin, pending_origin_at").eq("telegram_id", telegramId)
    .maybeSingle();
  if (!u?.pending_origin || !u.pending_origin_at) return;
  if (Date.now() - new Date(u.pending_origin_at).getTime() > PENDING_ORIGIN_MIN * 60_000) return;
  await db.from("requests").update({ origin: u.pending_origin }).eq("id", requestId);
  await db.from("users").update({ pending_origin: null, pending_origin_at: null }).eq("telegram_id", telegramId);
}

/** Yuklangan-u, ishlanmay qolgan fayllarni tozalash (kunlik hisobot bilan birga). */
async function cleanupUploads() {
  const { data } = await db.rpc("old_uploads");
  const names = (data ?? []) as string[];
  if (names.length) await db.storage.from("uploads").remove(names);
}

// ───────────────────────── Admin: hammaga xabar, ogohlantirish, kunlik hisobot ─────────────────────────

async function isAdmin(telegramId: number): Promise<boolean> {
  const { data } = await db.from("users").select("is_admin").eq("telegram_id", telegramId).maybeSingle();
  return !!data?.is_admin;
}

async function notifyAdmins(text: string) {
  const { data } = await db.from("users").select("telegram_id").eq("is_admin", true);
  for (const a of data ?? []) await sendMessage(a.telegram_id, text).catch((e) => console.error("notify", e));
}

const ALERT_WINDOW_MIN = 15;
const ALERT_MIN_FAILS = Number(Deno.env.get("ALERT_MIN_FAILS") ?? 3);
const ALERT_COOLDOWN_MIN = 30;

/** So'nggi 15 daqiqada 3+ so'rov xato bo'lsa, adminga yozadi (30 daqiqada ko'pi bilan bir marta). */
async function maybeAlert(lastError: string) {
  const since = new Date(Date.now() - ALERT_WINDOW_MIN * 60_000).toISOString();
  const { count: fails } = await db.from("requests").select("id", { count: "exact", head: true })
    .in("status", ["failed", "quota"]).gte("finished_at", since);
  if ((fails ?? 0) < ALERT_MIN_FAILS) return;
  const { data: ok } = await db.rpc("should_alert", { p_kind: "failures", p_cooldown_min: ALERT_COOLDOWN_MIN });
  if (!ok) return;
  const { count: done } = await db.from("requests").select("id", { count: "exact", head: true })
    .eq("status", "done").gte("finished_at", since);
  const busy = /429|503|band|high demand|javob boshlamadi|tugatmadi|vaqt tugadi/i.test(lastError);
  await notifyAdmins(
    `⚠️ Ogohlantirish: so'nggi ${ALERT_WINDOW_MIN} daqiqada ${fails} ta so'rov xato bilan tugadi ` +
      `(tayyor: ${done ?? 0}).\n` +
      (busy ? `Sabab: Gemini band yoki limit tugagan.\n` : ``) +
      `Oxirgi xato: ${lastError.replace(/\s+/g, " ").slice(0, 300)}\n\n` +
      `Keyingi ogohlantirish kamida ${ALERT_COOLDOWN_MIN} daqiqadan keyin.`,
  );
}

async function sendDailyReport() {
  await cleanupUploads().catch((e) => console.error("cleanupUploads", e));
  const { data, error } = await db.rpc("admin_stats");
  if (error) throw error;
  await notifyAdmins(reportText(data));
}

// deno-lint-ignore no-explicit-any
function reportText(s: any): string {
  const day = new Date().toLocaleDateString("ru-RU", { timeZone: "Asia/Tashkent", day: "2-digit", month: "2-digit" });
  // deno-lint-ignore no-explicit-any
  const top = (s.top ?? []).filter((u: any) => u.done_today > 0).sort((a: any, b: any) => b.done_today - a.done_today)
    // deno-lint-ignore no-explicit-any
    .slice(0, 5).map((u: any, i: number) => `${i + 1}. ${u.username ? "@" + u.username : u.first_name ?? "?"} — ${u.done_today} ta`);
  return `🌙 Kunlik hisobot (${day})\n\n` +
    `👥 Bugun: ${s.active_today} odam ishlatdi, +${s.users_new_today} yangi\n` +
    `📝 So'rovlar: ${s.req_today} (tayyor ${s.done_today}, xato ${s.fail_today})\n` +
    `👍/👎 Bugungi baholar: matn ${s.ratings?.up_today ?? 0}/${s.ratings?.down_today ?? 0}, ` +
    `annotatsiya ${s.ratings?.sum_up_today ?? 0}/${s.ratings?.sum_down_today ?? 0}\n` +
    (top.length ? `\n🏆 Bugun eng faol:\n${top.join("\n")}\n` : ``) +
    `\nJami: ${s.users_total} foydalanuvchi, ${s.done_total} ta tayyor matn.\nBatafsil: /stats`;
}

/** /broadcast <matn> yoki biror xabarga javob qilib /broadcast — avval tasdiq so'raladi. */
async function startBroadcast(chatId: number, msg: Msg) {
  const reply = msg.reply_to_message;
  const text = String(msg.text ?? "").replace(/^\/broadcast(@\w+)?\s*/i, "");
  if (!reply && !text.trim()) {
    return void await sendMessage(chatId,
      `📣 Hammaga xabar yuborish:\n\n` +
        `• /broadcast Matn — shu matn yuboriladi\n` +
        `• yoki istalgan xabarga (rasm, video, matn) javob (reply) qilib /broadcast yozing — o'sha xabar nusxasi yuboriladi.\n\n` +
        `Yuborishdan oldin tasdiq so'rayman.`);
  }
  const { count: total } = await db.from("users").select("telegram_id", { count: "exact", head: true })
    .is("blocked_at", null);
  const { data: b, error } = await db.from("broadcasts").insert({
    admin_chat: chatId,
    src_chat: reply ? chatId : null,
    src_message_id: reply?.message_id ?? null,
    text: reply ? null : text,
    total: total ?? 0,
  }).select("id").single();
  if (error) throw error;
  await tg("sendMessage", {
    chat_id: chatId,
    text: `📣 ${reply ? "Javob qilingan xabar" : "Quyidagi matn"} ${total ?? 0} kishiga yuboriladi.` +
      (reply ? `` : `\n\n${text}`) + `\n\nTasdiqlaysizmi?`,
    ...(reply ? { reply_parameters: { message_id: reply.message_id, allow_sending_without_reply: true } } : {}),
    link_preview_options: { is_disabled: true },
    reply_markup: inlineKeyboard([
      { text: `✅ Yuborish`, callback_data: `bc:go:${b.id}` },
      { text: `❌ Bekor qilish`, callback_data: `bc:no:${b.id}` },
    ]),
  });
}

// deno-lint-ignore no-explicit-any
async function handleBroadcastButton(cb: any, chatId: number, data: string) {
  if (!await isAdmin(cb.from.id)) return void await answerCallback(cb.id);
  const [, action, idStr] = data.split(":");
  const id = Number(idStr);
  const { data: b } = await db.from("broadcasts")
    .update({ status: action === "go" ? "sending" : "cancelled" })
    .eq("id", id).eq("status", "draft").select("id, total").maybeSingle();
  if (!b) return void await answerCallback(cb.id, "Bu xabar allaqachon yuborilgan yoki bekor qilingan.");
  await answerCallback(cb.id);
  if (action !== "go") return void await editMessage(chatId, cb.message.message_id, `❌ Bekor qilindi.`);
  await editMessage(chatId, cb.message.message_id, `📤 ${b.total} kishiga yuborilmoqda… Tugagach xabar beraman.`);
  await triggerBroadcast(id);
}

async function triggerBroadcast(id: number) {
  const res = await fetch(`${SUPABASE_URL}/functions/v1/telegram-webhook?bcast=${id}`, {
    method: "POST",
    headers: { "x-internal-secret": await internalSecret() },
  });
  await res.body?.cancel();
  if (!res.ok) throw new Error(`bcast trigger ${res.status}`);
}

const BCAST_BATCH = 250; // bitta chaqiruvda nechta odamga (~25 ta/soniya; Telegram cheklovi ~30)

async function runBroadcast(id: number) {
  const { data: b, error } = await db.from("broadcasts").select("*").eq("id", id).maybeSingle();
  if (error) throw error;
  if (!b || b.status !== "sending") return;
  const { data: users } = await db.from("users").select("telegram_id")
    .is("blocked_at", null).gt("telegram_id", b.cursor).order("telegram_id").limit(BCAST_BATCH);
  let { cursor, sent, failed, blocked } = b;
  for (const u of users ?? []) {
    const r = await sendBroadcastOne(b, u.telegram_id);
    if (r === "ok") sent++;
    else if (r === "blocked") {
      blocked++;
      await db.from("users").update({ blocked_at: new Date().toISOString() }).eq("telegram_id", u.telegram_id);
    } else failed++;
    cursor = u.telegram_id;
    await new Promise((res) => setTimeout(res, 40));
  }
  const more = (users ?? []).length === BCAST_BATCH;
  await db.from("broadcasts").update({
    cursor, sent, failed, blocked,
    ...(more ? {} : { status: "done", finished_at: new Date().toISOString() }),
  }).eq("id", id);
  if (more) return await triggerBroadcast(id);
  await sendMessage(b.admin_chat,
    `✅ Xabar yuborildi.\n\nYetib bordi: ${sent}\nBotni bloklagan: ${blocked}\nXato: ${failed}`);
}

// deno-lint-ignore no-explicit-any
async function sendBroadcastOne(b: any, chatId: number, retry = true): Promise<"ok" | "blocked" | "failed"> {
  try {
    if (b.src_message_id) {
      await tg("copyMessage", { chat_id: chatId, from_chat_id: b.src_chat, message_id: b.src_message_id });
    } else {
      await tg("sendMessage", { chat_id: chatId, text: b.text, link_preview_options: { is_disabled: true } });
    }
    return "ok";
  } catch (e) {
    if (e instanceof TelegramError && e.code === 429 && retry) {
      const wait = Number(e.message.match(/retry after (\d+)/i)?.[1] ?? 5);
      await new Promise((res) => setTimeout(res, (wait + 1) * 1000));
      return await sendBroadcastOne(b, chatId, false);
    }
    if (e instanceof TelegramError && (e.code === 403 || /deactivated|blocked|chat not found/i.test(e.message))) {
      return "blocked";
    }
    console.warn(`bcast ${b.id} -> ${chatId}:`, String(e).slice(0, 200));
    return "failed";
  }
}

// deno-lint-ignore no-explicit-any
function statsText(s: any): string {
  const types: Record<string, string> = {
    voice: "ovozli", video_note: "doira", audio: "audio", video: "video", document: "fayl", youtube: "YouTube", photo: "rasm",
  };
  const byType = Object.entries(s.by_type ?? {}).map(([k, v]) => `${types[k] ?? k} ${v}`).join(", ") || "—";
  const fmt = (iso: string | null) => iso
    ? new Date(iso).toLocaleString("ru-RU", { timeZone: "Asia/Tashkent", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" })
    : "—";
  // deno-lint-ignore no-explicit-any
  const rows = (s.top ?? []).map((u: any, i: number) => {
    const name = u.username ? `@${u.username}` : (u.first_name ?? "?");
    const today = u.done_today ? ` (bugun ${u.done_today})` : "";
    return `${i + 1}. ${name} — ${u.done_all} ta${today}, oxirgi: ${fmt(u.last_at)}`;
  });
  // deno-lint-ignore no-explicit-any
  const daily = (s.daily ?? []).filter((d: any) => d.users || d.done || d.new_users).map((d: any) => {
    const [, m, day] = String(d.day).split("-");
    return `${day}.${m} — ${d.users} odam, ${d.done} ta, +${d.new_users}`;
  });
  return `📊 Statistika\n\n` +
    `👥 Foydalanuvchilar: ${s.users_total} (bugun yangi: ${s.users_new_today})\n` +
    `Faol: bugun ${s.active_today}, 7 kunda ${s.active_7d}\n\n` +
    `📝 So'rovlar bugun: ${s.req_today} (tayyor ${s.done_today}, xato ${s.fail_today})\n` +
    `Jami: ${s.req_total} (tayyor ${s.done_total}), ~${s.minutes_total} daqiqa\n` +
    `Turlari: ${byType}\n\n` +
    `👍/👎 Baholar: matn ${s.ratings?.up ?? 0}/${s.ratings?.down ?? 0}, annotatsiya ${s.ratings?.sum_up ?? 0}/${s.ratings?.sum_down ?? 0}\n\n` +
    `📅 Kunlar bo'yicha (odam / tayyor matn / yangi):\n${daily.join("\n") || "—"}\n\n` +
    `🏆 Kim necha marta (tayyor matn):\n${rows.join("\n") || "—"}`;
}

/** Forward qilingan xabar qaysi kanal yoki guruhdan kelgani (va asl joylangan vaqti). */
function forwardOrigin(msg: Msg): Origin | null {
  const o = msg.forward_origin;
  const chat = o?.type === "channel" ? o.chat : o?.type === "chat" ? o.sender_chat : msg.forward_from_chat;
  const date = o?.date ?? msg.forward_date;
  if (!chat?.title || !date) return null;
  return { via: "telegram", chat: chat.type === "channel" ? "channel" : "group", title: String(chat.title).slice(0, 200), date };
}

/** Saqlangan manba; YouTube bo'lsa kanal nomini bir marta oEmbed orqali olamiz. */
// deno-lint-ignore no-explicit-any
async function originFor(req: any): Promise<Origin | null> {
  if (req.origin) return req.origin as Origin;
  if (!req.source_url) return null;
  try {
    const r = await fetch(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(req.source_url)}`,
      { signal: AbortSignal.timeout(5_000) });
    if (!r.ok) { await r.body?.cancel(); return null; }
    const name = String((await r.json()).author_name ?? "").trim();
    if (!name) return null;
    const origin: Origin = { via: "youtube", title: name.slice(0, 200) };
    await db.from("requests").update({ origin }).eq("id", req.id);
    return origin;
  } catch (e) {
    console.warn(`origin ${req.id}:`, String(e).slice(0, 200));
    return null;
  }
}

/** Matn yoki izohdan YouTube havolasini topadi va standart ko'rinishga keltiradi. */
function youtubeUrl(text: string | undefined): string | null {
  if (!text) return null;
  const m = text.match(
    /(?:https?:\/\/)?(?:www\.|m\.|music\.)?(?:youtube\.com\/(?:watch\?(?:[^\s#]*&)?v=|shorts\/|live\/|embed\/)|youtu\.be\/)([A-Za-z0-9_-]{11})/,
  );
  return m ? `https://www.youtube.com/watch?v=${m[1]}` : null;
}

// ───────────────────────── Uzun yozuvlar: bo'laklab ishlash ─────────────────────────

interface Job {
  src: { uri: string; mimeType?: string; geminiName?: string }; // YouTube havolasi yoki Gemini Files API fayli
  isVideo: boolean;
  kind: "video" | "audio";
  script: Script;
  duration: number | null; // noma'lum bo'lsa (YouTube) — bo'sh qism kelguncha davom etamiz
  next: number; // navbatdagi qism boshlanishi (soniya)
  parts: number;
  attempts: number;
  statusId: number;
  // Katta fayl (20 MB dan ortiq): avval VPS ovozini ajratadi, keyin qismlarga bo'linadi.
  prepare?: { fileId: string; tries: number };
}

function maxMb() {
  return Math.round(MAX_DOWNLOAD_BYTES / 1024 / 1024);
}

const MAX_JOB_SEC = 3 * 60 * 60; // xavfsizlik chegarasi
const MAX_ATTEMPTS = 3;

async function startLongJob(requestId: number, chatId: number, statusId: number, media: Media, script: Script) {
  try {
    let src: Job["src"];
    let prepare: Job["prepare"];
    if (media.url) {
      src = { uri: media.url };
    } else if ((media.fileSize ?? 0) > CLOUD_MAX_BYTES) {
      src = { uri: "" }; // VPS ovozni ajratgandan keyin to'ldiriladi
      prepare = { fileId: media.fileId, tries: 0 };
    } else {
      // Faylni Gemini'ga bir marta yuklaymiz — keyingi qismlar shu nusxadan o'qiydi.
      const bytes = await downloadFile(media.fileId);
      const up = await uploadToGemini(bytes, media.mimeType);
      src = { uri: up.uri, mimeType: media.mimeType, geminiName: up.name };
    }
    const job: Job = {
      src, isVideo: media.isVideo, kind: media.isVideo ? "video" : "audio", script,
      duration: media.duration ?? null, next: 0, parts: 0, attempts: 0, statusId, ...(prepare ? { prepare } : {}),
    };
    await db.from("requests").update({
      job, segments: [], file_id: media.url ? null : media.fileId, source_url: media.url ?? null,
    }).eq("id", requestId);
    await editMessage(chatId, statusId, prepare
      ? T.bigPrepare((media.fileSize! / 1024 / 1024).toFixed(0))
      : T.longStart(media.duration ? Math.ceil(media.duration / CHUNK_SEC) : null));
    await triggerStep(requestId);
  } catch (e) {
    console.error(`long ${requestId}`, e);
    const busy = e instanceof BusyError;
    await editMessage(chatId, statusId, media.url ? (busy ? T.busy : T.ytFailed) : (busy ? T.busy : T.failed)).catch(() => {});
    await finish(requestId, busy ? "quota" : "failed", { error: String(e).slice(0, 1000) });
  }
}

async function triggerStep(id: number, delayMs = 0) {
  if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
  const res = await fetch(`${SUPABASE_URL}/functions/v1/telegram-webhook?step=${id}`, {
    method: "POST",
    headers: { "x-internal-secret": await internalSecret() },
  });
  await res.body?.cancel();
  if (!res.ok) throw new Error(`step trigger ${res.status}`);
}

async function runStep(id: number) {
  const { data: req, error } = await db.from("requests")
    .select("id, status, chat_id, message_id, job, segments").eq("id", id).maybeSingle();
  if (error) throw error;
  if (!req || req.status !== "processing" || !req.job) return;
  const job = req.job as Job;
  if (job.prepare) return await prepareStep(req, job);
  const all: Segment[] = req.segments ?? [];
  const clip = { start: job.next, end: job.next + CHUNK_SEC };
  if (job.duration) clip.end = Math.min(clip.end, job.duration + 1);

  let segs: Segment[] | null = null;
  try {
    const r = await transcribe({ url: job.src.uri, mimeType: job.src.mimeType }, job.src.mimeType ?? "video/*",
      job.isVideo, Date.now() + GEMINI_BUDGET_MS, "segments", job.script, clip);
    segs = fixSegs(parseSegments(r.text), job.script);
    if (!segs) throw new Error(`Segment JSON buzuq: ${r.text.slice(0, 200)}`);
    // Model vaqtni qism boshidan sanagan bo'lsa (00:00 dan), umumiy vaqtga o'tkazamiz.
    if (clip.start > 0 && segs.length && segs[0].start < clip.start - 30) {
      segs = segs.map((x) => ({ ...x, start: x.start + clip.start, end: x.end + clip.start }));
    }
    // Faqat shu qismga tegishlilari (qo'shni qism bilan takrorlanmasin).
    segs = segs.filter((x) => x.start >= clip.start - 2 && x.start < clip.end + 2);
  } catch (e) {
    const known = (job.duration ?? 0) > 0;
    // Davomiyligi noma'lum va kamida bitta qism tayyor bo'lsa — oxiriga yetdik deb hisoblaymiz.
    if (!(e instanceof BusyError) && !known && job.parts > 0) {
      return await finishJob(req, job, all);
    }
    job.attempts++;
    console.warn(`step ${id}: qism ${clip.start}s xato (${job.attempts}/${MAX_ATTEMPTS}):`, String(e).slice(0, 200));
    if (job.attempts <= MAX_ATTEMPTS) {
      await db.from("requests").update({ job }).eq("id", id);
      return await triggerStep(id, 20_000);
    }
    if (all.length) return await finishJob(req, job, all, true);
    const busy = e instanceof BusyError;
    await editMessage(req.chat_id, job.statusId, job.src.geminiName ? (busy ? T.busy : T.failed) : (busy ? T.busy : T.ytFailed))
      .catch(() => {});
    await cleanupJob(job);
    return await finish(id, busy ? "quota" : "failed", { error: String(e).slice(0, 1000) });
  }

  all.push(...segs);
  job.parts++;
  job.attempts = 0;
  job.next = clip.end;
  const lastEnd = segs.length ? segs[segs.length - 1].end : 0;
  const done = job.duration
    ? job.next >= job.duration
    : segs.length === 0 || lastEnd < clip.end - 45 || job.next >= MAX_JOB_SEC;

  if (done || job.next >= MAX_JOB_SEC) return await finishJob(req, job, all);

  await db.from("requests").update({ job, segments: all }).eq("id", id);
  await editMessage(req.chat_id, job.statusId, T.longProgress(mmss(job.next), job.parts,
    job.duration ? Math.ceil(job.duration / CHUNK_SEC) : null));
  await triggerStep(id);
}

const MAX_PREPARE_TRIES = 45; // ~1 soat (har urinish ~60 s kutadi)

/** Katta fayl: VPS faylni Telegram'dan oladi va ovozini ajratadi; tayyor bo'lgach Gemini'ga yuklaymiz. */
// deno-lint-ignore no-explicit-any
async function prepareStep(req: any, job: Job) {
  const p = job.prepare!;
  let r;
  try {
    r = await prepareAudio(p.fileId);
  } catch (e) {
    console.warn(`prepare ${req.id}:`, String(e).slice(0, 200));
    r = { status: "pending" as const };
  }
  if (r.status === "pending") {
    p.tries++;
    if (p.tries > MAX_PREPARE_TRIES) r = { status: "error" as const, error: "vaqt tugadi" };
    else {
      await db.from("requests").update({ job }).eq("id", req.id);
      return await triggerStep(req.id, 3_000);
    }
  }
  if (r.status === "error") {
    console.error(`prepare ${req.id}: ${r.error}`);
    await editMessage(req.chat_id, job.statusId, T.failed).catch(() => {});
    return await finish(req.id, "failed", { error: `prepare: ${r.error}`.slice(0, 1000) });
  }
  try {
    const bytes = await downloadAudio(r.id);
    const up = await uploadToGemini(bytes, "audio/ogg");
    job.src = { uri: up.uri, mimeType: "audio/ogg", geminiName: up.name };
    job.isVideo = false; // endi faqat ovoz (annotatsiyada «Videomaterialda» so'zi saqlanadi)
    if (r.duration) job.duration = r.duration;
    delete job.prepare;
    await db.from("requests").update({ job }).eq("id", req.id);
    await editMessage(req.chat_id, job.statusId, T.longStart(job.duration ? Math.ceil(job.duration / CHUNK_SEC) : null));
    await triggerStep(req.id);
  } catch (e) {
    console.error(`prepare ${req.id} upload`, e);
    const busy = e instanceof BusyError;
    await editMessage(req.chat_id, job.statusId, busy ? T.busy : T.failed).catch(() => {});
    await finish(req.id, busy ? "quota" : "failed", { error: String(e).slice(0, 1000) });
  }
}

// deno-lint-ignore no-explicit-any
async function finishJob(req: any, job: Job, all: Segment[], partial = false) {
  await cleanupJob(job);
  if (!all.length) {
    await editMessage(req.chat_id, job.statusId, T.noSpeech);
    return await finish(req.id, "no_speech", { job });
  }
  all.sort((a, b) => a.start - b.start);
  const plain = toPlainText(all);
  await finish(req.id, "done", { job, segments: all, transcript: plain, text_length: plain.length });
  const body = toTimestampedText(all) + (partial ? `\n\n${T.longPartial(mmss(job.next))}` : "");
  await deliver(req.chat_id, job.statusId, req.message_id, body, resultKeyboard(req.id, true, job.script));
}

async function cleanupJob(job: Job) {
  if (job.src.geminiName) await deleteGeminiFile(job.src.geminiName);
}

function mmss(sec: number): string {
  const t = Math.max(0, Math.floor(sec));
  const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60;
  const p = (n: number) => String(n).padStart(2, "0");
  return h ? `${h}:${p(m)}:${p(s)}` : `${p(m)}:${p(s)}`;
}

/** Matnni yuboradi: kichik bo'lsa xabar(lar), katta bo'lsa .txt fayl. Tugma birinchi xabarga qo'yiladi. */
async function deliver(chatId: number, statusId: number, replyTo: number, text: string, keyboard?: unknown, name = "matn") {
  const chunks = splitText(text);
  if (chunks.length <= MAX_INLINE_CHUNKS) {
    await editMessage(chatId, statusId, chunks[0], keyboard);
    for (const c of chunks.slice(1)) await sendMessage(chatId, c);
    return;
  }
  await sendTextDocument(chatId, `${name}-${stamp()}.txt`, text + "\n", T.fileCaption, replyTo);
  const preview = text.slice(0, MAX_MESSAGE - 200).replace(/\s+\S*$/, "");
  await editMessage(chatId, statusId, `${T.longAsFile}\n\n${preview}…`, keyboard);
}

/** Natija ostidagi tugmalar: .srt (bo'laklar bo'lsa) va qisqa xulosa. */
function resultKeyboard(requestId: number, hasSegments: boolean, script: Script) {
  const row = [];
  if (hasSegments) row.push({ text: TS[script].srtButton, callback_data: `srt:${requestId}` });
  row.push({ text: TS[script].sumButton, callback_data: `sum:${requestId}` });
  return inlineKeyboard(row, rateRow("rt", requestId));
}

/** 👍/👎 qatori: rt — to'liq matn, ra — annotatsiya. */
function rateRow(kind: "rt" | "ra", requestId: number) {
  return [
    { text: "👍", callback_data: `${kind}:${requestId}:1` },
    { text: "👎", callback_data: `${kind}:${requestId}:-1` },
  ];
}

/** Bosilgan tugmani olib tashlaydi, qolganini qoldiradi. */
function keepOtherButton(chatId: number, cb: { message?: { message_id: number; reply_markup?: { inline_keyboard?: { callback_data?: string }[][] } } }, pressed: string) {
  const rows = cb.message?.reply_markup?.inline_keyboard ?? [];
  const left = rows.map((r) => r.filter((b) => b.callback_data !== pressed)).filter((r) => r.length);
  return tg("editMessageReplyMarkup", {
    chat_id: chatId,
    message_id: cb.message!.message_id,
    reply_markup: { inline_keyboard: left },
  }).catch(() => {});
}

/** "processing" holatida qotib qolgan (server uzib qo'ygan) tugmani 3 daqiqadan keyin qayta bosish mumkin. */
function staleIso() {
  return new Date(Date.now() - 3 * 60_000).toISOString();
}

function stamp() {
  return new Date().toISOString().slice(0, 16).replace(/[-:T]/g, "");
}

// deno-lint-ignore no-explicit-any
async function handleCallback(cb: any) {
  const data: string = cb.data ?? "";
  const chatId: number | undefined = cb.message?.chat?.id;
  if (!chatId || cb.message?.chat?.type !== "private") return void await answerCallback(cb.id);
  if (data.startsWith("script:")) return await handleScript(cb, chatId, data.slice(7));
  if (data.startsWith("sum:")) return await handleSummary(cb, chatId, Number(data.slice(4)));
  if (data.startsWith("srt:")) return await handleSrt(cb, chatId, Number(data.slice(4)));
  if (data.startsWith("bc:")) return await handleBroadcastButton(cb, chatId, data);
  if (data.startsWith("rt:") || data.startsWith("ra:")) return await handleRating(cb, chatId, data);
  if (!data.startsWith("ts:")) return void await answerCallback(cb.id);
  const requestId = Number(data.slice(3));

  // Atomar "band qilish": faqat o'z yozuvi, va faqat hali tayyorlanmagan (yoki xato bo'lgan) bo'lsa.
  const { data: req, error } = await db.from("requests")
    .update({ ts_status: "processing", ts_at: new Date().toISOString() })
    .eq("id", requestId)
    .eq("telegram_id", cb.from.id)
    .eq("status", "done")
    .not("file_id", "is", null)
    .or(`ts_status.is.null,ts_status.eq.failed,and(ts_status.eq.processing,ts_at.lt.${staleIso()})`)
    .select("id, file_id, mime_type, media_type, duration_sec, message_id")
    .maybeSingle();
  if (error) throw error;
  if (!req) {
    const { data: exists } = await db.from("requests").select("id").eq("id", requestId).eq("telegram_id", cb.from.id)
      .maybeSingle();
    return void await answerCallback(cb.id, exists ? T.tsAlready : T.tsNotFound);
  }

  await answerCallback(cb.id, T.tsStarted);
  await keepOtherButton(chatId, cb, data);
  const deadline = Date.now() + GEMINI_BUDGET_MS;
  const status = await sendMessage(chatId, T.tsProcessing, req.message_id ?? undefined);

  try {
    const bytes = await downloadFile(req.file_id);
    const isVideo = req.media_type === "video" || req.media_type === "video_note" ||
      (req.mime_type ?? "").startsWith("video/");
    const { text: raw, model } = await transcribe(bytes, req.mime_type ?? "audio/ogg", isVideo, deadline, "segments",
      await userScript(cb.from.id));

    const segs = parseSegments(raw, req.duration_sec ?? undefined);
    if (!segs) throw new Error(`Segment JSON buzuq: ${raw.slice(0, 200)}`);
    if (!segs.length) {
      await editMessage(chatId, status.message_id, T.tsNoSpeech);
      return await setTs(requestId, "done");
    }

    await deliver(chatId, status.message_id, req.message_id, `${T.tsHeader}\n\n${toTimestampedText(segs)}`, undefined, "vaqt");
    await sendTextDocument(chatId, `subtitr-${stamp()}.srt`, toSrt(segs), T.srtCaption, req.message_id ?? undefined,
      "application/x-subrip");
    await setTs(requestId, "done");
    console.log(`ts ${requestId}: ${segs.length} segment, ${model}`);
  } catch (e) {
    console.error(`ts ${requestId}`, e);
    const busy = e instanceof BusyError;
    await editMessage(chatId, status.message_id, busy ? T.tsBusy : T.tsFailed,
      inlineKeyboard([{ text: T.tsButton, callback_data: `ts:${requestId}` }])).catch(() => {});
    await setTs(requestId, "failed");
  }
}

/** .srt: saqlangan bo'laklardan yasaladi — Gemini chaqirilmaydi, bir zumda. */
// deno-lint-ignore no-explicit-any
async function handleSrt(cb: any, chatId: number, requestId: number) {
  const { data: req, error } = await db.from("requests")
    .select("id, segments, message_id")
    .eq("id", requestId)
    .eq("telegram_id", cb.from.id)
    .maybeSingle();
  if (error) throw error;
  if (!req?.segments?.length) return void await answerCallback(cb.id, T.tsNotFound);

  await answerCallback(cb.id);
  await keepOtherButton(chatId, cb, cb.data);
  await sendTextDocument(chatId, `subtitr-${stamp()}.srt`, toSrt(req.segments), T.srtCaption,
    req.message_id ?? undefined, "application/x-subrip");
}

// deno-lint-ignore no-explicit-any
async function handleSummary(cb: any, chatId: number, requestId: number) {
  const { data: req, error } = await db.from("requests")
    .update({ sum_status: "processing", sum_at: new Date().toISOString() })
    .eq("id", requestId)
    .eq("telegram_id", cb.from.id)
    .eq("status", "done")
    .not("transcript", "is", null)
    .or(`sum_status.is.null,sum_status.eq.failed,and(sum_status.eq.processing,sum_at.lt.${staleIso()})`)
    .select("id, transcript, message_id, media_type, mime_type, file_id, source_url, duration_sec, screen_text, origin")
    .maybeSingle();
  if (error) throw error;
  if (!req) {
    const { data: exists } = await db.from("requests").select("id").eq("id", requestId).eq("telegram_id", cb.from.id)
      .maybeSingle();
    return void await answerCallback(cb.id, exists ? T.sumAlready : T.tsNotFound);
  }

  await answerCallback(cb.id, T.tsStarted);
  await keepOtherButton(chatId, cb, cb.data);
  const script = await userScript(cb.from.id);
  const status = await sendMessage(chatId, TS[script].sumProcessing, req.message_id ?? undefined);
  try {
    const kind = kindOf(req);
    const deadline = Date.now() + GEMINI_BUDGET_MS;
    const screen = kind === "video" ? await screenTextFor(req, deadline) : "";
    const sum = await summarize(req.transcript, deadline, kind, script, screen);
    const { model } = sum;
    // Annotatsiya doim o'zbekcha: kirill tanlangan bo'lsa, qochib ketgan lotin so'zlarni o'giramiz.
    // Boshiga manba: "Telegram мессенжеридаги "X" номли каналда (соат 21:58да) жойлаштирилган видеоматериалда …"
    const text = withOrigin(script === "cyrl" ? toCyrillic(sum.text, "all") : sum.text, kind, script, await originFor(req));
    const full = `${TS[script].sumHeader}\n\n${text}`;
    if (full.length < MAX_MESSAGE - 200) {
      // Prezident, amaldorlar va asosiy tanqidiy joylar qalin (bold) bo'lib chiqadi.
      await editMessage(chatId, status.message_id, boldHtml(full), inlineKeyboard(rateRow("ra", requestId)), "HTML");
    } else {
      await deliver(chatId, status.message_id, req.message_id, stripBold(full), inlineKeyboard(rateRow("ra", requestId)),
        "annotatsiya");
    }
    await setSum(requestId, "done");
    console.log(`sum ${requestId}: ${text.length} belgi, ${model}`);
  } catch (e) {
    console.error(`sum ${requestId}`, e);
    const busy = e instanceof BusyError;
    await editMessage(chatId, status.message_id, busy ? T.tsBusy : T.sumFailed,
      inlineKeyboard([{ text: TS[script].sumButton, callback_data: `sum:${requestId}` }])).catch(() => {});
    await setSum(requestId, "failed");
  }
}

/**
 * Videodagi ekran yozuvlari (sarlavha, manzil, ismlar) — annotatsiya uchun.
 * Bir marta o'qilib, bazada saqlanadi. Xato bo'lsa annotatsiya ularsiz tayyorlanadi.
 */
// deno-lint-ignore no-explicit-any
async function screenTextFor(req: any, deadline: number): Promise<string> {
  if (req.screen_text !== null && req.screen_text !== undefined) return req.screen_text;
  if (!req.file_id && !req.source_url) return ""; // /katta orqali kelgan — faqat ovoz bor
  try {
    const input = req.source_url
      ? { url: req.source_url as string }
      : await downloadFile(req.file_id);
    // Ekran yozuvlariga ko'pi bilan ~50 s; qolgan vaqt annotatsiyaning o'ziga.
    const text = await readScreenText(input, req.mime_type ?? "video/mp4", Math.min(deadline - 30_000, Date.now() + 50_000),
      req.duration_sec);
    await db.from("requests").update({ screen_text: text }).eq("id", req.id);
    console.log(`screen ${req.id}: ${text.length} belgi`);
    return text;
  } catch (e) {
    console.warn(`screen ${req.id}:`, String(e).slice(0, 200));
    return "";
  }
}

/** 👍/👎: bahoni saqlaydi, tugmalarni olib tashlaydi; 👎 bo'lsa adminga xabar beradi. */
// deno-lint-ignore no-explicit-any
async function handleRating(cb: any, chatId: number, data: string) {
  const [kind, idStr, valStr] = data.split(":");
  const requestId = Number(idStr);
  const value = valStr === "1" ? 1 : -1;
  const col = kind === "ra" ? "sum_rating" : "rating";
  const { data: req, error } = await db.from("requests")
    .update({ [col]: value, rated_at: new Date().toISOString() })
    .eq("id", requestId).eq("telegram_id", cb.from.id)
    .select("id, media_type, source_url, transcript").maybeSingle();
  if (error) throw error;
  if (!req) return void await answerCallback(cb.id, T.tsNotFound);
  await answerCallback(cb.id, value === 1 ? T.rateThanks : T.rateSorry);
  // Shu qatordagi ikkala baho tugmasini olib tashlaymiz, qolgan tugmalar (.srt, annotatsiya) qoladi.
  // deno-lint-ignore no-explicit-any
  const rows: any[][] = cb.message?.reply_markup?.inline_keyboard ?? [];
  const left = rows.map((r) => r.filter((b) => !String(b.callback_data ?? "").startsWith(`${kind}:${requestId}:`)))
    .filter((r) => r.length);
  await tg("editMessageReplyMarkup", {
    chat_id: chatId, message_id: cb.message.message_id, reply_markup: { inline_keyboard: left },
  }).catch(() => {});
  if (value === -1) {
    const who = cb.from.username ? `@${cb.from.username}` : (cb.from.first_name ?? String(cb.from.id));
    const what = kind === "ra" ? "annotatsiya" : "matn";
    const src = req.source_url ? `\n${req.source_url}` : "";
    const preview = String(req.transcript ?? "").replace(/\s+/g, " ").slice(0, 300);
    await notifyAdmins(`👎 ${who} ${what}ni yoqtirmadi (so'rov #${req.id}, ${req.media_type}).${src}\n\n${preview}${preview.length >= 300 ? "…" : ""}`);
  }
}

/** Kirill rejimida so'z ichiga aralashib qolgan lotin harflarini tuzatadi. */
function fixSegs(segs: Segment[] | null, script: Script): Segment[] | null {
  if (!segs || script !== "cyrl") return segs;
  return segs.map((x) => ({ ...x, text: toCyrillic(x.text, "mixed") }));
}

/** Foydalanuvchi tanlagan yozuv (standart: kirill). */
async function userScript(telegramId: number): Promise<Script> {
  const { data } = await db.from("users").select("script").eq("telegram_id", telegramId).maybeSingle();
  return isScript(data?.script) ? data.script : "cyrl";
}

// deno-lint-ignore no-explicit-any
async function handleScript(cb: any, chatId: number, value: string) {
  if (!isScript(value)) return void await answerCallback(cb.id);
  await upsertUser(cb.from);
  const { error } = await db.from("users").update({ script: value }).eq("telegram_id", cb.from.id);
  if (error) throw error;
  await answerCallback(cb.id, T.scriptSaved(value));
  await editMessage(chatId, cb.message.message_id, T.scriptSaved(value));
}

async function setSum(id: number, sum_status: string) {
  const { error } = await db.from("requests").update({ sum_status, sum_at: new Date().toISOString() }).eq("id", id);
  if (error) console.error("setSum", error);
}

async function setTs(id: number, ts_status: string) {
  const { error } = await db.from("requests").update({ ts_status, ts_at: new Date().toISOString() }).eq("id", id);
  if (error) console.error("setTs", error);
}

function extractMedia(msg: Msg): Media | null {
  if (msg.voice) {
    return { kind: "voice", fileId: msg.voice.file_id, fileSize: msg.voice.file_size, duration: msg.voice.duration,
      mimeType: normalizeMime(msg.voice.mime_type ?? "audio/ogg"), isVideo: false };
  }
  if (msg.video_note) {
    return { kind: "video_note", fileId: msg.video_note.file_id, fileSize: msg.video_note.file_size,
      duration: msg.video_note.duration, mimeType: "video/mp4", isVideo: true };
  }
  if (msg.audio) {
    return { kind: "audio", fileId: msg.audio.file_id, fileSize: msg.audio.file_size, duration: msg.audio.duration,
      mimeType: normalizeMime(msg.audio.mime_type ?? "audio/mpeg"), isVideo: false };
  }
  if (msg.video) {
    return { kind: "video", fileId: msg.video.file_id, fileSize: msg.video.file_size, duration: msg.video.duration,
      mimeType: normalizeMime(msg.video.mime_type ?? "video/mp4"), isVideo: true };
  }
  const yt = youtubeUrl(msg.text ?? msg.caption);
  if (yt) return { kind: "youtube", fileId: "", url: yt, mimeType: "video/*", isVideo: true };
  if (Array.isArray(msg.photo) && msg.photo.length) {
    const p = msg.photo[msg.photo.length - 1]; // eng katta o'lcham
    return { kind: "photo", fileId: p.file_id, fileSize: p.file_size, mimeType: "image/jpeg", isVideo: false };
  }
  const doc = msg.document;
  if (doc) {
    const mime = normalizeMime(doc.mime_type ?? mimeFromName(doc.file_name ?? ""));
    if (/^image\/(jpeg|png|webp|heic|heif)$/.test(mime)) {
      return { kind: "photo", fileId: doc.file_id, fileSize: doc.file_size, mimeType: mime, isVideo: false };
    }
    if (mime.startsWith("audio/") || mime.startsWith("video/")) {
      return { kind: "document", fileId: doc.file_id, fileSize: doc.file_size, mimeType: mime,
        isVideo: mime.startsWith("video/") };
    }
  }
  return null;
}

function normalizeMime(mime: string): string {
  const m = mime.toLowerCase().split(";")[0].trim();
  const map: Record<string, string> = {
    "audio/x-m4a": "audio/mp4",
    "audio/m4a": "audio/mp4",
    "audio/mp3": "audio/mpeg",
    "audio/x-wav": "audio/wav",
    "audio/vnd.wave": "audio/wav",
    "audio/opus": "audio/ogg",
    "audio/x-flac": "audio/flac",
    "video/quicktime": "video/mov",
    "image/jpg": "image/jpeg",
  };
  return map[m] ?? m;
}

function mimeFromName(name: string): string {
  const ext = name.toLowerCase().split(".").pop() ?? "";
  const map: Record<string, string> = {
    mp3: "audio/mpeg", m4a: "audio/mp4", ogg: "audio/ogg", oga: "audio/ogg", opus: "audio/ogg",
    wav: "audio/wav", flac: "audio/flac", aac: "audio/aac", amr: "audio/amr",
    jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp", heic: "image/heic",
    mp4: "video/mp4", mov: "video/mov", webm: "video/webm", mkv: "video/x-matroska", avi: "video/avi", "3gp": "video/3gpp",
  };
  return map[ext] ?? "application/octet-stream";
}

async function upsertUser(from: Msg) {
  const { error } = await db.from("users").upsert({
    telegram_id: from.id,
    username: from.username ?? null,
    first_name: from.first_name ?? null,
    last_name: from.last_name ?? null,
    language_code: from.language_code ?? null,
    last_seen_at: new Date().toISOString(),
    blocked_at: null, // yana yozdi — demak botni blokdan chiqargan
  });
  if (error) console.error("upsertUser", error);
}

async function finish(id: number, status: string, extra: Record<string, unknown> = {}) {
  const { error } = await db.from("requests")
    .update({ status, finished_at: new Date().toISOString(), ...extra })
    .eq("id", id);
  if (error) console.error("finish", error);
  if (status === "failed" || status === "quota") {
    await maybeAlert(String(extra.error ?? status)).catch((e) => console.error("alert", e));
  }
}

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
}

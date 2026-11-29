// MatnQil — Bulut: katta fayldan ovozni telefonning o'zida ajratib (ffmpeg.wasm), botga yuboradi.
// Telegram 20 MB dan katta faylni botga bermaydi; bu sahifa o'sha cheklovni chetlab o'tadi.

import { FFmpeg } from "./vendor/ffmpeg/index.js";

const API = "https://mdkqeknigvfoeegpykxr.supabase.co/functions/v1/telegram-webhook";
const CORE_VERSION = "0.12.10";
const CORE_CDNS = [
  `https://cdn.jsdelivr.net/npm/@ffmpeg/core@${CORE_VERSION}/dist/esm`,
  `https://unpkg.com/@ffmpeg/core@${CORE_VERSION}/dist/esm`,
];
const MAX_BYTES = 2 * 1024 * 1024 * 1024;

const tg = window.Telegram?.WebApp;
tg?.ready();
tg?.expand();

const $ = (id) => document.getElementById(id);
const pick = $("pick"), input = $("file"), statusBox = $("status");

function show(step, pct, cls = "") {
  statusBox.style.display = "block";
  $("step").className = "step " + cls;
  $("step").textContent = step;
  if (pct != null) $("bar").style.width = `${Math.max(0, Math.min(100, pct))}%`;
}

function fail(msg) {
  show(msg, null, "err");
  pick.disabled = false;
  pick.textContent = "📁 Boshqa fayl tanlash";
  tg?.HapticFeedback?.notificationOccurred("error");
}

async function api(action, body) {
  const res = await fetch(`${API}?webapp=${action}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-tg-init-data": tg?.initData ?? "" },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.ok) throw new Error(data.message || `Server xatosi (${res.status})`);
  return data;
}

/** Fayl davomiyligini brauzerning o'zidan olamiz (tez, faylni o'qimaydi). */
function mediaDuration(file) {
  return new Promise((resolve) => {
    const el = document.createElement(file.type.startsWith("audio/") ? "audio" : "video");
    const url = URL.createObjectURL(file);
    const done = (v) => { URL.revokeObjectURL(url); resolve(v); };
    el.preload = "metadata";
    el.onloadedmetadata = () => done(Number.isFinite(el.duration) ? el.duration : null);
    el.onerror = () => done(null);
    setTimeout(() => done(null), 8000);
    el.src = url;
  });
}

async function blobURL(url, type) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: ${res.status}`);
  return URL.createObjectURL(new Blob([await res.arrayBuffer()], { type }));
}

let ffmpeg;
async function loadFFmpeg() {
  if (ffmpeg) return ffmpeg;
  const f = new FFmpeg();
  let lastErr;
  for (const base of CORE_CDNS) {
    try {
      show("Dastur yuklanmoqda… (faqat birinchi marta, ~30 MB)", 3);
      await f.load({
        coreURL: await blobURL(`${base}/ffmpeg-core.js`, "text/javascript"),
        wasmURL: await blobURL(`${base}/ffmpeg-core.wasm`, "application/wasm"),
      });
      ffmpeg = f;
      return f;
    } catch (e) {
      lastErr = e;
      console.warn("core", base, e);
    }
  }
  throw lastErr ?? new Error("ffmpeg yuklanmadi");
}

/** Videodan ovozni ajratadi: mono, 16 kHz, Opus 16 kbit/s (1 soat ≈ 7 MB). */
async function extractAudio(file, duration) {
  const f = await loadFFmpeg();
  let logDuration = null;
  const onLog = ({ message }) => {
    const m = message.match(/Duration: (\d+):(\d+):(\d+\.\d+)/);
    if (m && !logDuration) logDuration = +m[1] * 3600 + +m[2] * 60 + +m[3];
  };
  const onProgress = ({ time }) => {
    const total = duration || logDuration;
    if (total && time > 0) show(`Ovoz ajratilmoqda… ${Math.min(99, Math.round(time / 1e6 / total * 100))}%`,
      10 + Math.min(70, (time / 1e6 / total) * 70));
  };
  f.on("log", onLog);
  f.on("progress", onProgress);
  try {
    show("Ovoz ajratilmoqda…", 10);
    // Faylni xotiraga to'liq yuklamaslik uchun WORKERFS orqali to'g'ridan-to'g'ri o'qiymiz.
    await f.createDir("/in").catch(() => {});
    await f.mount("WORKERFS", { files: [file] }, "/in");
    const code = await f.exec(["-hide_banner", "-i", `/in/${file.name}`, "-vn", "-map", "0:a:0",
      "-ac", "1", "-ar", "16000", "-c:a", "libopus", "-b:a", "16k", "-application", "voip", "out.ogg"]);
    await f.unmount("/in").catch(() => {});
    if (code !== 0) throw new Error("Bu fayldan ovoz topilmadi yoki format qo'llab-quvvatlanmaydi.");
    const data = await f.readFile("out.ogg");
    await f.deleteFile("out.ogg").catch(() => {});
    return { blob: new Blob([data], { type: "audio/ogg" }), duration: duration || logDuration };
  } finally {
    f.off("log", onLog);
    f.off("progress", onProgress);
  }
}

/** Supabase Storage'ga yuklash (yuklanish foizi bilan). */
function uploadBlob(url, blob) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", url);
    xhr.setRequestHeader("x-upsert", "false");
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) show(`Yuborilmoqda… ${Math.round(e.loaded / e.total * 100)}%`, 80 + (e.loaded / e.total) * 18);
    };
    xhr.onload = () => (xhr.status >= 200 && xhr.status < 300 ? resolve() : reject(new Error(`Yuklash xatosi (${xhr.status})`)));
    xhr.onerror = () => reject(new Error("Internet aloqasi uzildi."));
    const form = new FormData();
    form.append("cacheControl", "3600");
    form.append("", blob, "audio.ogg");
    xhr.send(form);
  });
}

async function run(file) {
  pick.disabled = true;
  $("fname").textContent = `${file.name} · ${(file.size / 1024 / 1024).toFixed(0)} MB`;
  tg?.enableClosingConfirmation?.();
  try {
    if (!tg?.initData) throw new Error("Bu sahifani bot ichidan oching: @matnqil_bot → /katta");
    if (file.size > MAX_BYTES) throw new Error("Fayl 2 GB dan katta.");
    const kind = file.type.startsWith("audio/") ? "audio" : "video";
    const duration0 = await mediaDuration(file);
    // Limit va davomiylikni avval tekshiramiz — telefon bekorga ishlamasin.
    await api("check", { duration: duration0 });
    const { blob, duration } = await extractAudio(file, duration0);
    const up = await api("upload", { size: blob.size, duration });
    await uploadBlob(up.url, blob);
    show("Matnga aylantirish boshlanmoqda…", 99);
    await api("done", { path: up.path, duration, kind, name: file.name.slice(0, 200) });
    show("✅ Tayyor! Matn chatga keladi. Bu oynani yopishingiz mumkin.", 100, "ok");
    tg?.HapticFeedback?.notificationOccurred("success");
    tg?.disableClosingConfirmation?.();
    setTimeout(() => tg?.close(), 2500);
  } catch (e) {
    console.error(e);
    tg?.disableClosingConfirmation?.();
    fail(`😔 ${e?.message ?? e}`);
  }
}

pick.addEventListener("click", () => input.click());
input.addEventListener("change", () => {
  const file = input.files?.[0];
  input.value = "";
  if (file) run(file);
});

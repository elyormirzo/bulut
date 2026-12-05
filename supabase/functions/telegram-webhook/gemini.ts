// Gemini orqali transkripsiya.
// Kichik fayllar so'rov ichida (inline) yuboriladi, kattalari Files API orqali.

import { encodeBase64 } from "jsr:@std/encoding@1.0.10/base64";

const KEY = Deno.env.get("GEMINI_API_KEY") ?? "";
const BASE = "https://generativelanguage.googleapis.com";
const INLINE_MAX_BYTES = 7 * 1024 * 1024;
// 500/503 ("high demand") bo'lsa shu modelni qayta urinmaymiz — darhol keyingi modelga o'tamiz (tezroq).
const RETRY_DELAYS_MS: number[] = [];

// Birinchisi band bo'lsa yoki topilmasa, keyingisi sinab ko'riladi.
// (Bepul tarifda har bir modelning limiti alohida, shuning uchun 429 da ham keyingisiga o'tamiz.)
const MODELS = (Deno.env.get("GEMINI_MODELS") ?? "gemini-3.5-flash,gemini-3.6-flash,gemini-3-flash-preview,gemini-3.5-flash-lite,gemini-3.8-flash")
  .split(",").map((s) => s.trim()).filter(Boolean);

// Annotatsiya sifati muhim: avval asosiy model, band bo'lsa yengili.
const SUMMARY_MODELS = (Deno.env.get("GEMINI_SUMMARY_MODELS") ?? "gemini-3.5-flash,gemini-3.6-flash,gemini-3-flash-preview,gemini-3.5-flash-lite")
  .split(",").map((s) => s.trim()).filter(Boolean);
// Ekran yozuvlari uchun yengil model yetarli va ancha tez.
const SCREEN_MODELS = ["gemini-3.5-flash-lite", ...MODELS.filter((m) => m !== "gemini-3.5-flash-lite")];

// Bitta modelni qancha kutamiz (keyin keyingisiga o'tamiz).
const TRANSCRIBE_CALL_MS = Number(Deno.env.get("GEMINI_TRANSCRIBE_CALL_MS") ?? 75_000);
const SUMMARY_CALL_MS = Number(Deno.env.get("GEMINI_SUMMARY_CALL_MS") ?? 30_000);

export const NO_SPEECH = "[[NO_SPEECH]]";

/** Foydalanuvchi tanlagan yozuv: kirill (standart) yoki lotin. */
export type Script = "cyrl" | "latn";

function orthography(script: Script): string {
  return script === "cyrl"
    ? "The speech is mostly Uzbek. Write Uzbek in the Uzbek CYRILLIC alphabet with standard orthography: ў, қ, ғ, ҳ, ё, ю, я, ц, ъ (for example: «Ўзбекистон», «қишлоқ», «ғалаба», «ҳоким», «маъно»). Never use Latin letters for Uzbek words. Use only Uzbek Cyrillic letters: never Kazakh/Kyrgyz/Tatar letters such as ы, і, ә, ө, ү, ң, ұ, һ (write «қизидан», not «қызыдан»). Distinguish ҳ and қ, х and ҳ, ғ and г, ў and у carefully by the standard spelling of the word (for example «ҳосил», not «қосил»)." +
      COMMON
    : "The speech is mostly Uzbek. Write Uzbek in the modern Latin alphabet with standard orthography: use oʻ, gʻ (with ʻ) and ’ for the tutuq belgisi; sh, ch, ng as usual. Distinguish h, x and q carefully by the standard spelling of the word (for example «hosil», not «qosil»)." + COMMON;
}

/** Ikkala yozuv uchun umumiy: so'zlarni adabiy imloda, ismlarni to'g'ri yozish. */
const COMMON = " Speakers often use dialects and speak fast: recognise each word and write it in its standard literary Uzbek spelling (keep the speaker's words and word order; do not paraphrase). Write well-known names, places and organisations correctly (for example: Shavkat Mirziyoyev, Saida Mirziyoyeva, Prezident Administratsiyasi, IIV, DXX, hokimlik, Agrobank), in the same alphabet as the rest of the text. If a word is genuinely unclear, do not guess a similar-sounding word — mark it as unclear.";

function unclear(script: Script): string {
  return script === "cyrl" ? "(тушунарсиз)" : "(tushunarsiz)";
}

function textPrompt(script: Script): string {
  return `You are a professional transcriber. Transcribe ALL speech in this recording verbatim.

Rules:
- ${orthography(script)}
- If the speaker switches to Russian, English or another language, write those parts in that language as spoken (Russian in Cyrillic). Do not translate.
- Add normal punctuation and capitalization. Start a new paragraph when the topic or the speaker changes.
- Do not add timestamps, speaker labels, titles, notes, summaries or any commentary. Do not wrap the output in quotes or code blocks.
- Do not invent words. Write an unclear fragment as ${unclear(script)}.
- Ignore music and background noise.
- If there is no human speech at all, output exactly: ${NO_SPEECH}`;
}

/** Yozuvning bir qismi (soniya). */
export interface Clip {
  start: number;
  end: number;
}

function mmss(sec: number): string {
  const t = Math.max(0, Math.floor(sec));
  const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60;
  const p = (n: number) => String(n).padStart(2, "0");
  return h ? `${h}:${p(m)}:${p(s)}` : `${p(m)}:${p(s)}`;
}

function clipRule(clip?: Clip): string {
  if (!clip) return "";
  return `
- IMPORTANT: transcribe ONLY the speech between ${mmss(clip.start)} and ${mmss(clip.end)} of the recording; ignore everything before and after this range.
- All "start"/"end" times must be ABSOLUTE positions in the full recording (the first segment starts at about ${mmss(clip.start)}, not at 00:00).
- If there is no speech in this range (for example, the recording ends before ${mmss(clip.start)}), return an empty array.`;
}

function segmentsPrompt(script: Script, clip?: Clip): string {
  return `You are a professional subtitle editor. Transcribe ALL speech in this recording verbatim and split it into subtitle segments with accurate timestamps.

Rules:
- ${orthography(script)}
- If the speaker switches to Russian, English or another language, write those parts in that language as spoken (Russian in Cyrillic). Do not translate.
- Each segment: one short sentence or phrase, at most 84 characters and at most 7 seconds long. Never merge long passages into one segment.
- "start" and "end" are the times in the recording when the segment is spoken, formatted MM:SS.mmm (for example 01:15.250). Segments must be in order and must not overlap.
- Add normal punctuation and capitalization. No speaker labels, notes or commentary.
- Do not invent words. Write an unclear fragment as ${unclear(script)}. Ignore music and background noise.
- If there is no human speech at all, return an empty array.${clipRule(clip)}`;
}

const SEGMENTS_SCHEMA = {
  type: "ARRAY",
  items: {
    type: "OBJECT",
    properties: {
      start: { type: "STRING" },
      end: { type: "STRING" },
      text: { type: "STRING" },
    },
    required: ["start", "end", "text"],
    propertyOrdering: ["start", "end", "text"],
  },
};

/** Annotatsiya shabloni so'zlari — tanlangan yozuvda (model formatni aynan shunday takrorlashi uchun). */
const W = {
  cyrl: {
    video: "Видеоматериалда", audio: "Аудиоматериалда", photo: "Фотоматериалда", by: "томонидан", activity: "фаолияти танқид қилинган",
    author: "муаллиф: роли Исм Фамилия", target: "Исм Фамилия (лавозими)",
    also: "Шунингдек, материалда:", closeCrit: "каби ҳолатлар танқид остига олинган.",
    closeNeutral: "каби масалаларга эътибор қаратилган.", about: "ҳақида сўз боради",
    b1: "йўлларнинг таъмирланмагани;", b2: "маблағлар мақсадсиз сарфланганлиги;", b3: "иш ҳақи кечиктириб берилаётгани",
    place: "Фарғона вилояти Қува тумани Навбаҳор МФЙ Мустақиллик кўчасида",
    example: "блогер Эшмат Тошматов", president: "Президент", hokim: "туман ҳокими", tashkilot: "ташкилот",
    alphabet: "KIRILL",
  },
  latn: {
    video: "Videomaterialda", audio: "Audiomaterialda", photo: "Fotomaterialda", by: "tomonidan", activity: "faoliyati tanqid qilingan",
    author: "muallif: roli Ism Familiya", target: "Ism Familiya (lavozimi)",
    also: "Shuningdek, materialda:", closeCrit: "kabi holatlar tanqid ostiga olingan.",
    closeNeutral: "kabi masalalarga eʼtibor qaratilgan.", about: "haqida soʻz boradi",
    b1: "yoʻllarning taʼmirlanmagani;", b2: "mablagʻlar maqsadsiz sarflanganligi;", b3: "ish haqi kechiktirib berilayotgani",
    place: "Fargʻona viloyati Quva tumani Navbahor MFY Mustaqillik koʻchasida",
    example: "bloger Eshmat Toshmatov", president: "Prezident", hokim: "tuman hokimi", tashkilot: "tashkilot",
    alphabet: "LOTIN",
  },
};

/** Foydalanuvchi bergan namunaviy annotatsiya (uslub uchun). */
const SAMPLE = `Видеоматериалда жазони ижро этиш муассасасида сақланаётган блогер А.Мўминовнинг 8 кундан буён очлик эълон қилгани, колония маъмурияти (хусусан, муассаса ходимлари А.Болтаев, О.Бегматов) томонидан сохта айбловлар билан 3 суткага изоляторга жойлаштирилгани, тиббий қисмга ётқизилишига тўсқинлик қилинаётгани ҳамда шаънини таҳқирловчи ҳолатларга дуч келаётгани ҳақидаги аудиомурожаатлари эълон қилинган.
Материал муаллифи ушбу аудиоёзувларга таянган ҳолда А.Мўминовни «Президент Мирзиёевнинг сиёсий маҳбуси» деб атаб, унинг ҳибсга олиниши ва колониядаги оғир шароитларини давлат раҳбари бошчилигидаги ҳукуматнинг сиёсий буюртмаси, сўз эркинлигига нисбатан босим ва «террор сиёсати» сифатида кескин танқид қилади.`;

/**
 * Annotatsiya ko'rsatmasi: 1-xatboshi — materialda nima ko'rsatilgan (kim, qayerda, nima bo'lgan);
 * 2-xatboshi — muallif kimni va nimani tanqid qilyapti; ixtiyoriy "Shuningdek, materialda:" ro'yxati.
 */
/** Material turi: annotatsiya "Видеоматериалда / Аудиоматериалда / Фотоматериалда" bilan boshlanadi. */
export type Kind = "video" | "audio" | "photo";

function kindLabel(kind: Kind, script: Script): string {
  const w = W[script];
  return kind === "video" ? w.video : kind === "photo" ? w.photo : w.audio;
}

/** Annotatsiya hajmi material uzunligiga qarab: qisqa matn — qisqa, uzun matn — kengroq. */
function sizeFor(len: number) {
  if (len < 1500) return { p1: "1–2", p2: "1–2", total: "2–4", max: 600, bullets: 2, bold: "2–4" };
  if (len < 5000) return { p1: "2–3", p2: "1–3", total: "4–6", max: 1000, bullets: 3, bold: "3–6" };
  if (len < 15000) return { p1: "2–4", p2: "2–3", total: "5–8", max: 1500, bullets: 4, bold: "4–7" };
  return { p1: "3–5", p2: "2–4", total: "6–10", max: 2000, bullets: 5, bold: "5–8" };
}

function summaryPrompt(kind: Kind, script: Script, textLen = 0): string {
  const w = W[script];
  const z = sizeFor(textLen);
  const label = kindLabel(kind, script);
  const what = kind === "photo"
    ? "fotomaterial (rasmli post)dagi yozuvlar, rasm tavsifi va post matni"
    : `${kind === "video" ? "videomaterial" : "audiomaterial"}ning toʻliq matni`;
  return `Quyida ${what} berilgan. Uning annotatsiyasini oʻzbek tilida, faqat ${w.alphabet} yozuvida, rasmiy-axborot uslubida yoz.

ENG ASOSIY URGʻU (har doim): materialda quyidagilarga nisbatan aytilgan har qanday gap, baho, ayblov yoki talab annotatsiyada ALBATTA va birinchi navbatda koʻrsatilsin:
Prezident; Prezident oila aʼzolari; Prezident Administratsiyasi; hukumat, vazirlar va boshqa amaldorlar; hokimlar va boshqa davlat xizmatchilari; davlat idoralari va tashkilotlari (IIV, prokuratura, sud, DXX, koloniya maʼmuriyati va h.k.); blogerlar, jurnalistlar, huquq himoyachilari, muxolifatchilar va siyosatchilar.
Bu shaxslar haqidagi gaplarni yumshatma va tushirib qoldirma: kim, kimga nisbatan nima degani aniq yozilsin, eng keskin iboralar «…» ichida aynan keltirilsin (masalan, Prezidentga isteʼfo talabi, «terror siyosati» kabi baholar). Annotatsiyaning qolgan qismi shu urgʻuga boʻysunsin. Agar materialda bu shaxslar yoki idoralar tilga olinmagan boʻlsa, ularni annotatsiyaga umuman qoʻshma.

Avval matnni diqqat bilan oʻqib, oʻzing uchun aniqlab ol (javobga yozma):
- Materialda KIM gapiryapti: material muallifi (bloger, jurnalist) va materialga qoʻshilgan boshqa ovozlar (masalan, mahbusning audiomurojaati, intervyu beruvchi) — ularni bir-biri bilan adashtirma. Gapirayotgan shaxsning ismini matndan aniqlashga harakat qil.
- JOY: voqea qayerda (viloyat, tuman, MFY, koʻcha, muassasa — masalan, jazoni ijro etish muassasasi, maktab, kasalxona)?
- Kimlar tilga olingan: tanqid qilingan amaldorlar, xodimlar, idoralar (ism-familiyasi, lavozimi bilan).
- Muallif aslida NIMANI va KIMNI tanqid qilyapti, qanday keskin iboralar ishlatyapti?

QALIN AJRATISH: Prezident, uning oilasi, Administratsiyasi, amaldorlar, hokimlar, davlat idoralari, blogerlar, huquq himoyachilari, muxolifatchilar va siyosatchilar haqidagi eng muhim iboralarni hamda materialdagi eng muhim tanqidiy va salbiy holatlarni ikki yulduzcha ichiga ol: **ibora**. Butun gapni emas, faqat asosiy iborani (2–6 soʻz) ajrat; jami ${z.bold} ta joy.

Javob tuzilishi (** dan boshqa Markdown belgilari, sarlavha va boʻlim nomlarisiz):
1-xatboshi — ${z.p1} gap. "${label}" soʻzi bilan boshlansin. Materialda aynan nima koʻrsatilgani yoki eʼlon qilingani: kim (maqomi va ismi bilan), qayerda, nima boʻlgan, qachon, qancha (raqamlar), kimlar tomonidan — aniq faktlar. Birinchi navbatda materialdagi salbiy holatlar: qonunbuzarlik, zoʻravonlik, adolatsizlik, korrupsiya, aldov, zarar, huquqlar buzilishi, eʼtiborsizlik — kim tomonidan, kimga nisbatan. Gapirayotgan shaxs ismi aytilmagan boʻlsa, maqomi bilan yoz (masalan, "fuqaro", "ayol", "yer egasi").
2-xatboshi — faqat material muallifi oʻzi aniq tanqid, baho, talab yoki chaqiriq bildirgan boʻlsa: ${z.p2} gap, "Material muallifi …" deb boshlanadi. Muallif kimni yoki nimani (ayniqsa Prezident, amaldorlar va davlat idoralarini) tanqid qilgani, qanday talab qoʻygani — aynan matndagi iboralari bilan, eng keskinlari «…» ichida. Muallif tanqid yoki talab bildirmagan boʻlsa, 2-xatboshini UMUMAN YOZMA.
Agar yuqorida aytilmagan muhim tanqidiy yoki salbiy fakt qolgan boʻlsa, boʻsh qatordan keyin "${w.also}" qatori va koʻpi bilan ${z.bullets} ta qisqa band ("• " bilan, "-gani", "-ganligi", "-ayotgani" shaklida, oxirida ";", oxirgisida belgi yoʻq) qoʻsh. Muhim fakt qolmagan boʻlsa, bu roʻyxatni yozma.

QATʼIY QOIDALAR:
- Shaxslarni ismining bosh harfi va familiyasi bilan yoz: "А.Мўминов", "О.Бегматов" (lotinda: "A.Moʻminov"). Lavozimi yoki maqomi aytilgan boʻlsa, oldidan yoz: "muassasa xodimi A.Boltayev", "bloger A.Moʻminov".
- OʻZINGDAN HECH NARSA QOʻSHMA. Faqat matnda (va ekrandagi yozuvlarda) aynan aytilgan narsani yoz. Matnda yoʻq ism, lavozim, idora, joy, sana, raqam, sabab, oqibat, baho, xulosa, izoh yoki umumlashtirma qoʻshma; oʻz fikringni yozma; taxmin qilma. Matnda noaniq boʻlgan narsani yozma. Ism aniq eshitilmagan boʻlsa, uni yozma.
- HAJM: jami ${z.total} gap, ${z.max} belgidan oshmasin. Annotatsiya materialning mazmunini TOʻLIQ ochib bersin: undagi barcha asosiy tanqidiy va salbiy holatlar, ayblovlar, shikoyatlar va talablar qamrab olinsin; ikkinchi darajali, neytral va ijobiy tafsilotlarni qisqartir yoki tushirib qoldir. Gaplar aniq, grammatik toʻgʻri va tushunarli boʻlsin; keraksiz soʻzlar va takrorlar boʻlmasin.
- MAVHUM GAPLAR YOZMA. "muammolar koʻtarilgan", "turli masalalar haqida soʻz boradi", "jiddiy noqulaylik", "holatlar tanqid qilingan" kabi umumiy iboralar oʻrniga ANIQ FAKTLARNI yoz: kim (ism-familiya, lavozim, maqom), kimga murojaat qilgan, qayerda (viloyat, tuman, MFY, koʻcha, uy raqami, obyekt nomi), nima qilgan yoki nima boʻlgan, qachon, raqamlar va summalar. Har bir gap kamida bitta aniq fakt yoki shaxsni oʻz ichiga olsin. "… haqida soʻz boradi", "… norozilik bildiradi", "… masalasi koʻtarilgan" kabi boʻsh yakunlar ham TAQIQLANADI: oʻrniga aynan nima boʻlgani yoziladi ("… ekani maʼlum qilingan", "… gani koʻrsatilgan").
- Eng muhim raqamlar, sanalar, maydonlar, summalar, manzillar va tashkilot nomlarini annotatsiyaga kirit (matnda qanday boʻlsa, shunday).
- Kompaniya, firma, brend, obyekt (bino, restoran, toʻyxona, savdo markazi), kanal va boshqa nomlarni ASLIDAGIDEK, oʻz yozuvida (lotin nom lotinda, masalan «City Tower», «Lambo Villa») «…» ichida yoz; ularni kirillga oʻgirma va tarjima qilma. Nomning aslini ekrandagi yozuvlardan ol; matnda faqat kirillda boʻlsa, matndagidek yoz.
- Salomlashish, obunaga chaqiriq, layk soʻrash kabi gaplarni eʼtiborsiz qoldir.
- Matn rus yoki boshqa tilda boʻlsa ham annotatsiya oʻzbekcha (${w.alphabet}) boʻlsin.
- “Ekrandagi yozuvlar” berilgan boʻlsa, ulardagi joy, ism-familiya, lavozim, idora, sana va raqamlardan ham foydalan. Kanal nomi, logotip va reklamani eʼtiborsiz qoldir.

YAXSHI ANNOTATSIYA NAMUNASI (faqat uslub, tuzilish va aniqlik darajasi uchun; undagi ism, joy va voqealarni HECH QACHON koʻchirma, javobni ${w.alphabet} yozuvida yoz):
${SAMPLE}
`;
}

/** Videoda ekranda ko'ringan yozuvlarni o'qish ko'rsatmasi. */
function screenPrompt(): string {
  return `Bu videoda EKRANDA KOʻRINADIGAN YOZUVLARNI aniqla: sarlavhalar, titrlar va subtitrlar, joy nomlari va manzillar, ism-familiya va lavozimlar, tashkilot nomlari, sanalar, raqamlar, plakat, eʼlon va lavhalardagi matnlar.
Qoidalar:
- Har bir yozuvni bir marta, birinchi koʻringan vaqti bilan alohida qatorda yoz: [MM:SS] yozuv
- Yozuvni oʻzgartirmasdan, ekrandagi tilida va alifbosida yoz. Tarjima qilma, izoh qoʻshma.
- Ovozli nutqni yozma — faqat ekrandagi matn.
- Kanal logotipi, “subscribe”/“obuna boʻling”, ijtimoiy tarmoq belgilari, soat kabi doimiy bezaklarni yozma.
- Ekranda hech qanday mazmunli yozuv boʻlmasa, faqat ${NO_SCREEN_TEXT} deb yoz.`;
}

export const NO_SCREEN_TEXT = "[[NONE]]";
const SCREEN_MAX_SEC = 20 * 60; // sarlavha va asosiy ma'lumot odatda boshida — tokenni tejaymiz

/** Videodagi ekran yozuvlarini o'qiydi ([MM:SS] yozuv qatorlari). Yozuv bo'lmasa — bo'sh satr. */
export async function readScreenText(input: MediaInput, mimeType: string, deadline: number, durationSec?: number | null):
  Promise<string> {
  const span = Math.min(durationSec || SCREEN_MAX_SEC, SCREEN_MAX_SEC);
  const meta = { videoMetadata: { fps: span <= 300 ? 1 : 0.3, endOffset: `${Math.ceil(span)}s` } };
  let uploaded: { name: string; uri: string } | null = null;
  try {
    let media: Record<string, unknown>;
    if (!(input instanceof Uint8Array)) {
      media = { fileData: { fileUri: input.url, ...(input.mimeType ? { mimeType: input.mimeType } : {}) }, ...meta };
    } else if (input.length <= INLINE_MAX_BYTES) {
      media = { inlineData: { mimeType, data: encodeBase64(input) }, ...meta };
    } else {
      uploaded = await uploadFile(input, mimeType);
      media = { fileData: { mimeType, fileUri: uploaded.uri }, ...meta };
    }
    // Yengil model birinchi: ekran yozuvlari uchun yetarli va ancha tez.
    const { text } = await runModels([media, { text: screenPrompt() }], true, deadline,
      { mediaResolution: "MEDIA_RESOLUTION_MEDIUM", maxOutputTokens: 4096 }, SCREEN_MODELS, 40_000);
    const clean = text.trim();
    return clean.includes(NO_SCREEN_TEXT) && clean.length < 20 ? "" : clean.slice(0, 4000);
  } finally {
    if (uploaded) await deleteGeminiFile(uploaded.name);
  }
}

/** Gemini limiti yoki vaqtincha band — foydalanuvchiga "navbat ko'p" deyiladi. */
export class BusyError extends Error {}

/** Vaqt chegarasi tugadi (Supabase funksiyani o'chirib qo'yishidan oldin to'xtaymiz). */
export class TimeoutError extends BusyError {}

class ModelNotFound extends Error {}

export interface Transcript {
  text: string; // mode "text": tayyor matn; mode "segments": JSON massiv (string)
  model: string;
}

export type Mode = "text" | "segments";

/** Kirish: fayl baytlari yoki YouTube havolasi (Gemini uni o'zi ochadi). */
export type MediaInput = Uint8Array | { url: string; mimeType?: string };

export async function transcribe(
  input: MediaInput,
  mimeType: string,
  isVideo: boolean,
  deadline: number, // Date.now() bo'yicha: shu vaqtgacha javob bo'lmasa, to'xtatamiz
  mode: Mode = "text",
  script: Script = "cyrl",
  clip?: Clip, // faqat shu qism (uzun yozuvlar bo'laklab ishlanganda)
): Promise<Transcript> {
  let uploaded: { name: string; uri: string } | null = null;
  try {
    let media: Record<string, unknown>;
    if (!(input instanceof Uint8Array)) {
      media = { fileData: { fileUri: input.url, ...(input.mimeType ? { mimeType: input.mimeType } : {}) } };
      // Video uchun Gemini o'zi kesadi; audio uchun ko'rsatmadagi vaqt oralig'i yetarli.
      if (clip && isVideo) media.videoMetadata = { startOffset: `${Math.floor(clip.start)}s`, endOffset: `${Math.ceil(clip.end)}s` };
    } else if (input.length <= INLINE_MAX_BYTES) {
      media = { inlineData: { mimeType, data: encodeBase64(input) } };
    } else {
      uploaded = await uploadFile(input, mimeType);
      media = { fileData: { mimeType, fileUri: uploaded.uri } };
    }
    const parts = [media, { text: mode === "segments" ? segmentsPrompt(script, clip) : textPrompt(script) }];
    const extra: Record<string, unknown> = mode === "segments"
      ? { responseMimeType: "application/json", responseSchema: SEGMENTS_SCHEMA }
      : {};
    return await runModels(parts, isVideo, deadline, extra, MODELS, TRANSCRIBE_CALL_MS);
  } finally {
    if (uploaded) {
      fetch(`${BASE}/v1beta/${uploaded.name}`, { method: "DELETE", headers: { "x-goog-api-key": KEY } })
        .then((r) => r.body?.cancel())
        .catch(() => {});
    }
  }
}

/** Tayyor matndan qisqa xulosa (audio qayta yuborilmaydi — tez va arzon). Yengil model birinchi. */
export function summarize(
  transcript: string,
  deadline: number,
  kind: Kind,
  script: Script = "cyrl",
  screenText = "",
): Promise<Transcript> {
  const models = [...SUMMARY_MODELS, ...MODELS.filter((m) => !SUMMARY_MODELS.includes(m))];
  const screen = screenText ? `\nEkrandagi yozuvlar (videoda koʻringan matnlar):\n${screenText}\n` : "";
  return runModels([{ text: `${summaryPrompt(kind, script, transcript.length)}${screen}\nMatn:\n${transcript}` }], false, deadline,
    { temperature: 0, maxOutputTokens: 2048 }, models, SUMMARY_CALL_MS);
}

/** Modellarni navbat bilan sinaydi: band (503/429) yoki topilmasa keyingisiga o'tadi. */
async function runModels(
  parts: unknown[],
  isVideo: boolean,
  deadline: number,
  extra: Record<string, unknown>,
  models: string[],
  callMs: number,
): Promise<Transcript> {
  let lastErr: unknown;
  let anyBusy = false;
  for (const model of models) {
    try {
      if (deadline - Date.now() < 10_000) break;
      return { text: await generate(model, parts, isVideo, Math.min(deadline, Date.now() + callMs), extra, deadline), model };
    } catch (e) {
      if (e instanceof TimeoutError) throw e;
      if (e instanceof BusyError) { anyBusy = true; lastErr = e; console.warn(`${model} band:`, String(e).slice(0, 200)); continue; }
      if (e instanceof ModelNotFound) { lastErr = e; console.warn(`${model} topilmadi:`, e.message); continue; }
      throw e;
    }
  }
  if (anyBusy || deadline - Date.now() < 10_000) {
    throw lastErr instanceof BusyError ? lastErr : new BusyError(String(lastErr ?? "vaqt tugadi"));
  }
  throw lastErr ?? new Error("Gemini modeli topilmadi");
}

// Model shu vaqt ichida birinchi bo'lakni yubormasa — osilib qolgan deb hisoblab, keyingisiga o'tamiz.
const FIRST_CHUNK_MS = Number(Deno.env.get("GEMINI_FIRST_CHUNK_MS") ?? 30_000);

/**
 * Gemini'ni oqim (SSE) rejimida chaqiradi.
 * callDeadline — shu modelga ajratilgan vaqt; tugasa BusyError (keyingi model sinaladi).
 * deadline — umumiy vaqt; tugasa TimeoutError (boshqa urinish yo'q).
 */
async function generate(
  model: string,
  parts: unknown[],
  isVideo: boolean,
  callDeadline: number,
  extra: Record<string, unknown> = {},
  deadline = callDeadline,
): Promise<string> {
  const generationConfig: Record<string, unknown> = { temperature: 0, maxOutputTokens: 32768, ...extra };
  if (isVideo && !generationConfig.mediaResolution) generationConfig.mediaResolution = "MEDIA_RESOLUTION_LOW";
  // "O'ylash"ni minimal qilamiz: transkripsiya uchun keraksiz va juda sekinlashtiradi.
  if (model.startsWith("gemini-2.5")) generationConfig.thinkingConfig = { thinkingBudget: 0 };
  else generationConfig.thinkingConfig = { thinkingLevel: "minimal" };

  for (let attempt = 0; ; attempt++) {
    if (deadline - Date.now() < 5_000) throw new TimeoutError(`${model}: vaqt tugadi`);
    const left = callDeadline - Date.now();
    if (left < 3_000) throw new BusyError(`${model}: ajratilgan vaqt tugadi`);
    const t0 = Date.now();
    const ctrl = new AbortController();
    let why = "";
    const stop = (reason: string) => { why = reason; ctrl.abort(); };
    const totalTimer = setTimeout(() => stop("total"), left);
    let firstTimer: ReturnType<typeof setTimeout> | undefined = setTimeout(() => stop("first"), Math.min(FIRST_CHUNK_MS, left));
    const gotFirst = () => { if (firstTimer !== undefined) { clearTimeout(firstTimer); firstTimer = undefined; } };

    try {
      let res: Response;
      try {
        res = await fetch(`${BASE}/v1beta/models/${model}:streamGenerateContent?alt=sse`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-goog-api-key": KEY },
          body: JSON.stringify({ contents: [{ role: "user", parts }], generationConfig }),
          signal: ctrl.signal,
        });
      } catch (e) {
        throw abortError(e, why, model, t0, deadline);
      }

      if (!res.ok) {
        gotFirst();
        const errText = await res.text();
        console.log(`${model} -> ${res.status} (${Date.now() - t0} ms)`);
        if (res.status === 400 && generationConfig.thinkingConfig && /thinking/i.test(errText)) {
          delete generationConfig.thinkingConfig; // bu model bunday sozlamani qo'llamaydi
          continue;
        }
        if (res.status === 404) throw new ModelNotFound(`${model}: ${errText.slice(0, 300)}`);
        if (res.status === 429) throw new BusyError(`Gemini 429: ${errText.slice(0, 300)}`);
        if ((res.status === 500 || res.status === 503) && attempt < RETRY_DELAYS_MS.length) {
          await new Promise((r) => setTimeout(r, RETRY_DELAYS_MS[attempt]));
          continue;
        }
        if (res.status === 500 || res.status === 503) throw new BusyError(`Gemini ${res.status}: ${errText.slice(0, 300)}`);
        throw new Error(`Gemini ${res.status}: ${errText.slice(0, 500)}`);
      }

      // SSE: har bir "data: {...}" — javobning navbatdagi bo'lagi.
      let text = "";
      let finish = "";
      let block = "";
      let buf = "";
      const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += value;
          let idx;
          while ((idx = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, idx).trim();
            buf = buf.slice(idx + 1);
            if (!line.startsWith("data:")) continue;
            gotFirst();
            const chunk = JSON.parse(line.slice(5));
            const cand = chunk.candidates?.[0];
            for (const p of cand?.content?.parts ?? []) if (!p.thought && p.text) text += p.text;
            if (cand?.finishReason) finish = cand.finishReason;
            if (chunk.promptFeedback?.blockReason) block = chunk.promptFeedback.blockReason;
          }
        }
      } catch (e) {
        throw abortError(e, why, model, t0, deadline);
      }
      console.log(`${model} -> 200 (${Date.now() - t0} ms, ${text.length} belgi, ${finish || "?"})`);
      text = text.trim();
      if (!text) throw new Error(`Gemini bo'sh javob qaytardi: ${block || finish || "empty"}`);
      return text;
    } finally {
      clearTimeout(totalTimer);
      gotFirst();
    }
  }
}

/** Uzilish sababiga qarab: model osilgan/sekin -> BusyError (keyingi model), umumiy vaqt tugagan -> TimeoutError. */
function abortError(e: unknown, why: string, model: string, t0: number, deadline: number): Error {
  if (!why) return e instanceof Error ? e : new Error(String(e));
  const sec = Math.round((Date.now() - t0) / 1000);
  const msg = why === "first" ? `${model}: ${sec} s da javob boshlamadi` : `${model}: ${sec} s da tugatmadi`;
  console.log(msg);
  return deadline - Date.now() < 10_000 ? new TimeoutError(msg) : new BusyError(msg);
}

/** Diagnostika: bu kalit bilan ochiq "flash" modellari va har biriga qisqa sinov so'rovi. */
export async function diagnose(only?: string[]) {
  const r = await fetch(`${BASE}/v1beta/models?pageSize=200`, { headers: { "x-goog-api-key": KEY } });
  const list = r.ok ? await r.json() : { error: r.status };
  const flash = (list.models ?? [])
    .filter((m: { name: string; supportedGenerationMethods?: string[] }) =>
      /flash/.test(m.name) && m.supportedGenerationMethods?.includes("generateContent"))
    .map((m: { name: string }) => m.name.replace("models/", ""));
  const probes: Record<string, string> = {};
  const toProbe = (only?.length ? only : MODELS).filter((m) => /^gemini-[\w.-]+$/.test(m)).slice(0, 8);
  for (const model of toProbe) {
    const t0 = Date.now();
    try {
      const res = await fetch(`${BASE}/v1beta/models/${model}:generateContent`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": KEY },
        body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "Say OK" }] }] }),
        signal: AbortSignal.timeout(30_000),
      });
      const body = await res.text();
      probes[model] = `${res.status} ${Date.now() - t0}ms ${res.ok ? "" : body.slice(0, 160)}`;
    } catch (e) {
      probes[model] = `xato ${Date.now() - t0}ms ${String(e).slice(0, 100)}`;
    }
  }
  return { models_list_status: r.status, flash, probes };
}

/** Diagnostika: YouTube videosini o'qiy olishini tekshirish (vaqtinchalik). */
export async function diagnoseYoutube(id: string) {
  if (!/^[A-Za-z0-9_-]{11}$/.test(id)) return { error: "id" };
  const t0 = Date.now();
  try {
    const r = await transcribe({ url: `https://www.youtube.com/watch?v=${id}` }, "video/*", true, Date.now() + 60_000);
    return { ms: Date.now() - t0, model: r.model, text: r.text.slice(0, 300) };
  } catch (e) {
    return { ms: Date.now() - t0, error: String(e).slice(0, 400) };
  }
}

/** Faylni Gemini'ga bir marta yuklaydi (uzun yozuvning hamma qismlari shu nusxadan foydalanadi; 48 soat saqlanadi). */
export function uploadToGemini(bytes: Uint8Array, mimeType: string) {
  return uploadFile(bytes, mimeType);
}

export async function deleteGeminiFile(name: string) {
  await fetch(`${BASE}/v1beta/${name}`, { method: "DELETE", headers: { "x-goog-api-key": KEY } })
    .then((r) => r.body?.cancel())
    .catch(() => {});
}

/** Diagnostika: YouTube videosining bir qismini o'qish (vaqtinchalik). */
export async function diagnoseYoutubeClip(id: string, start: number, end: number) {
  if (!/^[A-Za-z0-9_-]{11}$/.test(id)) return { error: "id" };
  const t0 = Date.now();
  try {
    const r = await transcribe({ url: `https://www.youtube.com/watch?v=${id}` }, "video/*", true, Date.now() + 100_000,
      "segments", "latn", { start, end });
    return { ms: Date.now() - t0, model: r.model, text: r.text.slice(0, 600) };
  } catch (e) {
    return { ms: Date.now() - t0, error: String(e).slice(0, 400) };
  }
}

async function uploadFile(bytes: Uint8Array, mimeType: string): Promise<{ name: string; uri: string }> {
  const start = await fetch(`${BASE}/upload/v1beta/files`, {
    method: "POST",
    headers: {
      "x-goog-api-key": KEY,
      "X-Goog-Upload-Protocol": "resumable",
      "X-Goog-Upload-Command": "start",
      "X-Goog-Upload-Header-Content-Length": String(bytes.length),
      "X-Goog-Upload-Header-Content-Type": mimeType,
      "content-type": "application/json",
    },
    body: JSON.stringify({ file: { display_name: `matnqil-${Date.now()}` } }),
  });
  if (start.status === 429) throw new BusyError("Gemini upload 429");
  const uploadUrl = start.headers.get("x-goog-upload-url");
  await start.body?.cancel();
  if (!start.ok || !uploadUrl) throw new Error(`Gemini upload start ${start.status}`);

  const up = await fetch(uploadUrl, {
    method: "POST",
    headers: { "X-Goog-Upload-Offset": "0", "X-Goog-Upload-Command": "upload, finalize" },
    body: new Blob([bytes as BlobPart]),
  });
  if (!up.ok) throw new Error(`Gemini upload ${up.status}: ${(await up.text()).slice(0, 300)}`);
  let file = (await up.json()).file as { name: string; uri: string; state?: string };

  // Video fayllar avval qayta ishlanadi (PROCESSING → ACTIVE).
  for (let i = 0; file.state === "PROCESSING" && i < 30; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    const r = await fetch(`${BASE}/v1beta/${file.name}`, { headers: { "x-goog-api-key": KEY } });
    if (!r.ok) throw new Error(`Gemini file status ${r.status}`);
    file = await r.json();
  }
  if (file.state && file.state !== "ACTIVE") throw new Error(`Gemini file state: ${file.state}`);
  return { name: file.name, uri: file.uri };
}

/** Material qayerdan kelgani: forward qilingan Telegram kanal/guruh yoki YouTube kanali. */
export type Origin =
  | { via: "telegram"; chat: "channel" | "group"; title: string; date: number }
  | { via: "youtube"; title: string };

function tashkentTime(unix: number): string {
  return new Date(unix * 1000).toLocaleTimeString("ru-RU", { timeZone: "Asia/Tashkent", hour: "2-digit", minute: "2-digit" });
}

/**
 * Annotatsiya boshini aniqlashtiradi: "Видеоматериалда …" →
 * "Telegram мессенжеридаги "X" номли каналда (соат 21:58да) жойлаштирилган видеоматериалда …".
 * Model yozgan matn transliteratsiyadan o'tgandan keyin chaqiriladi (kanal nomi o'zgarmasin).
 */
export function withOrigin(text: string, kind: Kind, script: Script, origin?: Origin | null): string {
  if (!origin?.title) return text;
  const label = kindLabel(kind, script);
  const at = text.search(/\S/);
  const body = text.slice(Math.max(at, 0));
  const bold = body.startsWith(`**${label}`);
  if (!body.startsWith(label) && !bold) return text;
  const lower = label.charAt(0).toLocaleLowerCase("uz") + label.slice(1);
  const title = origin.title.replace(/["«»]/g, "").trim();
  let pre: string;
  if (origin.via === "youtube") {
    pre = script === "cyrl"
      ? `YouTube видеохостингидаги "${title}" номли каналда жойлаштирилган ${lower}`
      : `YouTube videohostingidagi "${title}" nomli kanalda joylashtirilgan ${lower}`;
  } else {
    const t = tashkentTime(origin.date);
    const where = origin.chat === "channel" ? (script === "cyrl" ? "каналда" : "kanalda") : (script === "cyrl" ? "гуруҳда" : "guruhda");
    pre = script === "cyrl"
      ? `Telegram мессенжеридаги "${title}" номли ${where} (соат ${t}да) жойлаштирилган ${lower}`
      : `Telegram messenjeridagi "${title}" nomli ${where} (soat ${t} da) joylashtirilgan ${lower}`;
  }
  return bold ? `**${pre}${body.slice(label.length + 2)}` : `${pre}${body.slice(label.length)}`;
}

/** Rasmdagi yozuvlarni o'qish ko'rsatmasi (yozuv bo'lmasa — qisqa tavsif). */
function imagePrompt(script: Script): string {
  const alphabet = W[script].alphabet;
  return `Bu rasmda (skrinshot, hujjat, eʼlon, plakat, post) KOʻRINADIGAN BARCHA YOZUVLARNI aynan koʻchir: sarlavhalar, asosiy matn, izohlar, ism-familiya va lavozimlar, manzillar, sanalar, raqamlar, muhr va imzo yonidagi yozuvlar.
Qoidalar:
- Yozuvni asl tilida va asl alifbosida, oʻzgartirmasdan va tarjima qilmasdan yoz. Xatboshi va roʻyxatlarni saqla.
- Telefon holat paneli (soat, batareya), ijtimoiy tarmoq tugmalari, layk/koʻrishlar soni, logotip va reklama kabi bezaklarni yozma.
- Oʻqib boʻlmaydigan joyni (oʻqilmadi) deb belgilab qoʻy. Hech narsani toʻqima.
- Rasmda oʻqiladigan yozuv boʻlmasa yoki juda oz boʻlsa, oxirida "${IMAGE_DESC}" bilan boshlanadigan alohida qatorda rasmda nima tasvirlangani (odamlar, joy, obyekt, holat) haqida oʻzbek tilida, ${alphabet} yozuvida 1–3 gap yoz.
- Izoh, sarlavha yoki Markdown belgilari qoʻshma.`;
}

export const IMAGE_DESC = "[Rasm tavsifi]";

/**
 * Rasm(lar)dagi matnni o'qiydi (OCR); yozuv bo'lmasa tavsif qaytaradi.
 * Albom bo'lsa (bir nechta rasm) — bitta so'rovda, har bir rasm "— N-rasm —" qatori bilan.
 */
export function readImages(images: { bytes: Uint8Array; mimeType: string }[], deadline: number, script: Script):
  Promise<Transcript> {
  const many = images.length > 1;
  const intro = many
    ? `Senga bitta postdagi ${images.length} ta rasm (albom) tartib bilan berilgan. Har bir rasmni "${albumMark(1)}", "${albumMark(2)}" kabi alohida qatordan boshlab, tartib bilan koʻchir; rasm tavsifi kerak boʻlsa, oʻsha rasm qismining oxiriga yoz.\n\n`
    : "";
  const parts: unknown[] = images.map((im) => ({ inlineData: { mimeType: im.mimeType, data: encodeBase64(im.bytes) } }));
  parts.push({ text: intro + imagePrompt(script) });
  return runModels(parts, false, deadline,
    { mediaResolution: many ? "MEDIA_RESOLUTION_MEDIUM" : "MEDIA_RESOLUTION_HIGH", maxOutputTokens: 16384 }, MODELS,
    many ? 90_000 : 60_000);
}

export function albumMark(n: number): string {
  return `— ${n}-rasm —`;
}

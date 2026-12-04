// Foydalanuvchiga ko'rinadigan barcha matnlar (o'zbek, lotin).
// Natija bilan bog'liq tugma va sarlavhalar foydalanuvchi tanlagan yozuvda: TS.cyrl / TS.latn.

import type { Script } from "./gemini.ts";

export const TS: Record<Script, {
  srtButton: string; sumButton: string; sumHeader: string; sumProcessing: string; photoText: string; captionText: string;
  photoDesc: string; albumText: (n: number) => string;
}> = {
  cyrl: {
    photoText: `🖼 Расмдаги матн:`,
    captionText: `✍️ Пост матни:`,
    photoDesc: `🖼 Расм тавсифи:`,
    albumText: (n: number) => `🖼 Расмлардаги матн (${n} та расм):`,
    srtButton: `🎬 .srt субтитр`,
    sumButton: `📝 Аннотация`,
    sumHeader: `📝 Аннотация`,
    sumProcessing: `⏳ Аннотация тайёрланмоқда…`,
  },
  latn: {
    photoText: `🖼 Rasmdagi matn:`,
    captionText: `✍️ Post matni:`,
    photoDesc: `🖼 Rasm tavsifi:`,
    albumText: (n: number) => `🖼 Rasmlardagi matn (${n} ta rasm):`,
    srtButton: `🎬 .srt subtitr`,
    sumButton: `📝 Annotatsiya`,
    sumHeader: `📝 Annotatsiya`,
    sumProcessing: `⏳ Annotatsiya tayyorlanmoqda…`,
  },
};

export function isScript(v: unknown): v is Script {
  return v === "cyrl" || v === "latn";
}

function sizeText(mb: number) {
  return mb >= 1000 ? `${Math.round(mb / 1000)} GB` : `${mb} MB`;
}

export const T = {
  start: (name: string, limit: number, maxMb: number) =>
    `Assalomu alaykum, ${name}! 👋\n\n` +
    `Men MatnQil — Bulut botiman. O'zbekcha nutqni matnga aylantiraman.\n\n` +
    `Menga yuboring:\n` +
    `🎤 ovozli xabar\n` +
    `⭕ video-doira\n` +
    `🎵 audio fayl (mp3, m4a, ogg, wav…)\n` +
    `🎬 video fayl\n` +
    `🔗 YouTube havolasi\n` +
    `🖼 rasm yoki rasmli post (rasmdagi yozuvni o'qiyman)\n\n` +
    `Men esa uni matn qilib qaytaraman.\n\n` +
    `Cheklovlar: fayl ${sizeText(maxMb)} gacha (kattasi uchun — /katta), kuniga ${limit} ta so'rov.\n` +
    `Yordam: /help`,

  help: (limit: number, maxMin: number, maxMb: number) =>
    `ℹ️ Qanday ishlatiladi\n\n` +
    `1. Ovozli xabar, video-doira, audio yoki video yuboring (boshqa chatdan forward qilsangiz ham bo'ladi) ` +
    `yoki YouTube havolasini tashlang.\n` +
    `2. Bir necha soniya kuting.\n` +
    `3. Matn shu yerga keladi. Uzun matn .txt fayl bo'lib keladi.\n\n` +
    `Cheklovlar:\n` +
    `• Fayl hajmi ${sizeText(maxMb)} gacha. Kattaroq video/audio (2 GB gacha) — /katta orqali\n` +
    `• Uzun yozuvlar qismlarga bo'lib ishlanadi (${Math.round(maxMin / 60)} soatgacha)\n` +
    `• Kuniga ${limit} ta so'rov\n\n` +
    `Fayl katta bo'lsa, siqib yoki bo'laklarga bo'lib yuboring.\n\n` +
    `Buyruqlar:\n/start — boshlash\n/help — yordam\n/limit — bugungi limit\n/katta — katta fayl (20 MB dan ortiq)\n/yozuv — kirill yoki lotin yozuvi`,

  limit: (used: number, limit: number) =>
    `📊 Bugun ${used} / ${limit} ta so'rov ishlatildi.\n` +
    (used >= limit
      ? `Limit tugadi. Ertaga (Toshkent vaqti bilan 00:00 dan keyin) yana foydalanishingiz mumkin.`
      : `Yana ${limit - used} ta so'rov qoldi.`),

  processing: `⏳ Matnga aylantirilmoqda…`,
  processingYt: `⏳ YouTube videosi matnga aylantirilmoqda…`,
  processingPhoto: `⏳ Rasmdagi yozuv o'qilmoqda…`,
  processingAlbum: (n: number) => `⏳ Albom (${n} ta rasm) — yozuvlar o'qilmoqda…`,
  noText: `🤔 Rasmda o'qiladigan yozuv topilmadi va post matni yo'q.`,
  longStart: (parts: number | null) =>
    `⏳ Uzun yozuv — qismlarga bo'lib matnga aylantirilmoqda` + (parts ? ` (${parts} qism)` : ``) + `.\n` +
    `Har bir qism tayyor bo'lganda shu yerda ko'rsataman. Bir oz vaqt oladi.`,
  longProgress: (upTo: string, done: number, total: number | null) =>
    `⏳ Matnga aylantirilmoqda… ${upTo} gacha tayyor` + (total ? ` (${done}/${total} qism)` : ` (${done} qism)`) + `.`,
  longPartial: (upTo: string) =>
    `⚠️ Navbat ko'pligi sababli faqat ${upTo} gacha bo'lgan qism matnga aylantirildi.`,
  ytFailed:
    `😔 YouTube videosini o'qib bo'lmadi.\n` +
    `Video ochiq (public) ekanini tekshiring — yopiq, faqat havola orqali ko'rinadigan yoki yoshga cheklangan videolar ishlamaydi.\n` +
    `(Bu so'rov limitingizdan yechilmadi.)`,
  ytTimeout:
    `😔 Video juda uzun yoki hozir navbat ko'p — ajratilgan vaqtga sig'madi.\n` +
    `Hozircha 15–20 daqiqagacha bo'lgan videolar ishonchli ishlaydi. Birozdan keyin yana urinib ko'ring.\n` +
    `(Bu so'rov limitingizdan yechilmadi.)`,

  tooBig: (mb: string, maxMb: number) =>
    `😔 Fayl juda katta (${mb} MB).\n\n` +
    `Hozircha ${sizeText(maxMb)} gacha bo'lgan faylni qabul qilaman. ` +
    `Faylni siqib yoki bo'laklarga bo'lib yuboring.`,
  tooBigWebApp: (mb: string) =>
    `📦 Fayl katta (${mb} MB) — Telegram botlarga 20 MB dan kattasini bermaydi.\n\n` +
    `Pastdagi tugmani bosing va shu faylni qayta tanlang: telefoningiz undan ovozni ajratib, ` +
    `menga yuboradi (2 GB gacha). Bu so'rov limitingizdan yechilmadi.`,
  katta:
    `📤 Katta video yoki audio (20 MB dan 2 GB gacha)\n\n` +
    `Tugmani bosing va faylni tanlang. Telefoningiz undan faqat ovozni ajratib, menga yuboradi — ` +
    `matn shu chatga keladi.`,
  kattaButton: `📤 Katta faylni yuklash`,
  uploadReceived: (name: string) =>
    `📥 Fayl qabul qilindi${name ? `: ${name}` : ``}\n⏳ Matnga aylantirish boshlanmoqda…`,
  bigPrepare: (mb: string) =>
    `⏳ Katta fayl (${mb} MB) qabul qilindi. Avval yuklab olinib, ovozi ajratilmoqda…\n` +
    `Bu bir necha daqiqa olishi mumkin, keyin matnga aylantirish boshlanadi.`,

  tooLong: (maxMin: number) =>
    `😔 Yozuv juda uzun. Hozircha ${maxMin} daqiqagacha bo'lgan yozuvni qabul qilaman. ` +
    `Uni bo'laklarga bo'lib yuboring.`,

  limitReached: (limit: number) =>
    `⛔ Bugungi limit tugadi (${limit} ta so'rov).\n` +
    `Ertaga (Toshkent vaqti bilan 00:00 dan keyin) yana foydalanishingiz mumkin.`,

  busy:
    `🙏 Hozir navbat ko'p. Birozdan keyin qayta urinib ko'ring.\n` +
    `(Bu so'rov limitingizdan yechilmadi.)`,

  noSpeech: `🤔 Bu yozuvda nutq topilmadi. Boshqa fayl yuborib ko'ring.`,

  failed:
    `😔 Matnga aylantirib bo'lmadi. Birozdan keyin qayta urinib ko'ring.\n` +
    `(Bu so'rov limitingizdan yechilmadi.)`,

  unsupported:
    `Men ovozli xabar, video-doira, audio, video, rasm (rasmli post) va YouTube havolalarini matnga aylantiraman. ` +
    `Shulardan birini yuboring. Yordam: /help`,

  longAsFile: `📄 Matn uzun bo'lgani uchun fayl qilib yubordim.`,

  fileCaption: `MatnQil — Bulut · @matnqil_bot`,

  scriptAsk: (cur: Script) =>
    `✍️ Matn va annotatsiya qaysi yozuvda chiqsin?\n` +
    `Hozir: ${cur === "cyrl" ? "Кирилл" : "Lotin"}`,
  scriptSaved: (s: Script) =>
    s === "cyrl" ? `✅ Энди матн кирилл ёзувида чиқади.` : `✅ Endi matn lotin yozuvida chiqadi.`,

  tsButton: `⏱ Vaqt belgilari va .srt`,
  srtButton: `🎬 .srt subtitr`,
  sumButton: `📝 Annotatsiya`,
  sumProcessing: `⏳ Annotatsiya tayyorlanmoqda…`,
  sumHeader: `📝 Annotatsiya`,
  sumAlready: `Bu yozuvning annotatsiyasi allaqachon tayyorlangan yoki tayyorlanmoqda.`,
  sumFailed: `😔 Annotatsiyani tayyorlab bo'lmadi. Tugmani birozdan keyin qayta bosib ko'ring.`,
  tsProcessing: `⏳ Vaqt belgilari va subtitr tayyorlanmoqda…`,
  tsStarted: `Tayyorlanmoqda…`,
  tsAlready: `Bu yozuv uchun subtitr allaqachon tayyorlangan yoki tayyorlanmoqda.`,
  tsNotFound: `Bu yozuv topilmadi. Faylni qaytadan yuboring.`,
  tsHeader: `⏱ Vaqt belgilari bilan:`,
  srtCaption:
    `🎬 Subtitr fayli (.srt).\n` +
    `Videoga qo'shish: video muharririda (CapCut, Premiere, VLC…) "Subtitr qo'shish" orqali shu faylni tanlang.\n\n` +
    `MatnQil — Bulut · @matnqil_bot`,
  rateThanks: `Rahmat! 🙏`,
  rateSorry: `Rahmat, fikringiz uchun! Yaxshilashga harakat qilamiz.`,
  tsNoSpeech: `🤔 Vaqt belgilari uchun nutq topilmadi.`,
  tsFailed:
    `😔 Subtitrni tayyorlab bo'lmadi. Tugmani birozdan keyin qayta bosib ko'ring.`,
  tsBusy:
    `🙏 Hozir navbat ko'p. Tugmani birozdan keyin qayta bosib ko'ring.`,
};

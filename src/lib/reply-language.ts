/**
 * Bahasa komentar untuk balas komentar otomatis (src/lib/threads-replies.ts).
 *
 * Aturan "balas dalam bahasa komentar" di prompt saja kalah oleh gaya sapaan wajib (mis. gue/lo) dan tema akun
 * yang berbahasa Indonesia, jadi bahasanya ditentukan di kode: dikirim ke AI sebagai baris wajib dan hasilnya dicek
 * sebelum dikirim. Hanya bahasa yang bisa dikenali dengan yakin; selain itu null (perilaku lama, tanpa batasan).
 */

export type ReplyLang = "id" | "en" | "ja" | "zh" | "ko";

export const LANG_NAMES: Record<ReplyLang, string> = {
  id: "Indonesia",
  en: "Inggris",
  ja: "Jepang",
  zh: "Mandarin",
  ko: "Korea",
};

const KANA = /[぀-ヿㇰ-ㇿｦ-ﾟ]/g;
const HAN = /[㐀-䶿一-鿿豈-﫿]/g;
const HANGUL = /[ᄀ-ᇿ㄰-㆏가-힯]/g;

const EN_WORDS = new Set(
  "the a an and or but yet so is are was were be been am i you he she we they it this that that's what which who why how when where to of in on at for with from by about can could would should will do does did not no yes yeah agree mean think know like just really very all my your our their me him her them have has had there here than then because if only also never same too".split(
    " "
  )
);
// Indonesia + Melayu (keduanya dibalas bahasa Indonesia), termasuk singkatan obrolan.
const ID_WORDS = new Set(
  "yang yg dan dengan dgn ini itu aku saya gue gw gua lo lu loe kamu kak kakak bang bro bre mas mbak sis banget bgt gak ga nggak enggak tidak tak juga jg sih ya iya aja saja udah udh sudah sdh belum blm bener benar betul setuju dari buat untuk utk kalau kalo klo kl mau bisa ada apa lagi jadi jd karena krn soalnya tapi tp masih emang memang kayak kaya gimana bagaimana kenapa mana sama semua orang lebih paling nih tuh deh dong kok wkwk wkwkwk kan pun ke di dulu nya atau tgh skang sekarang boleh pernah baru coba nah makanya jangan asal ikut doang gitu gini terus malah biar soal sambil pas lah dah mending tetap tetep kita kami mereka dia bikin pake pakai kadang suka cuma cuman banyak sedikit dikit".split(
    " "
  )
);

const count = (text: string, re: RegExp) => (text.match(re) ?? []).length;

function wordHits(text: string): { en: number; id: number; words: number } {
  const words = text.toLowerCase().match(/[a-z]+(?:'[a-z]+)?/g) ?? [];
  let en = 0;
  let id = 0;
  for (const w of words) {
    if (EN_WORDS.has(w)) en++;
    if (ID_WORDS.has(w)) id++;
  }
  return { en, id, words: words.length };
}

/** Teks tanpa tautan, mention, dan tagar (tidak ikut menentukan bahasa). */
const strip = (text: string) => text.replace(/https?:\/\/\S+|www\.\S+|[@#][\w.]+/g, " ");

/** Bahasa komentar bila yakin; null bila tidak jelas (terlalu pendek, campur, emoji saja). */
export function detectLanguage(raw: string): ReplyLang | null {
  const text = strip(raw ?? "");
  if (count(text, KANA) >= 2) return "ja";
  if (count(text, HANGUL) >= 2) return "ko";
  if (count(text, HAN) >= 2) return "zh";
  const { en, id } = wordHits(text);
  if (en >= 2 && en > id * 2) return "en";
  if (id >= 1 && id >= en) return "id";
  return null;
}

/** Balasan memakai bahasa yang diminta? Untuk null / Indonesia selalu lolos (tidak dibatasi). */
export function matchesLanguage(reply: string, lang: ReplyLang | null): boolean {
  if (!lang || lang === "id") return true;
  const text = strip(reply);
  if (lang === "ja") return count(text, KANA) >= 2;
  if (lang === "ko") return count(text, HANGUL) >= 2;
  if (lang === "zh") return count(text, HAN) >= 2 && count(text, KANA) === 0;
  // Inggris: tanpa huruf CJK, dan kata Indonesia paling banyak separuh kata Inggris (tanpa keduanya = lolos).
  if (count(text, KANA) + count(text, HAN) + count(text, HANGUL) > 0) return false;
  const { en, id } = wordHits(text);
  return id <= en / 2;
}

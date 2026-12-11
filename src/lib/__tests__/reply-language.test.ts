/**
 * Bahasa balasan komentar (src/lib/reply-language.ts + threads-replies.ts): komentar Jepang/Mandarin/Inggris dibalas
 * dalam bahasanya, gaya sapaan gue/lo tidak dipakai untuk komentar asing, dan balasan salah bahasa tidak dikirim.
 * Contoh komentar diambil dari balasan nyata di produksi (11 Des 2026).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const ai = vi.hoisted(() => ({ queue: [] as unknown[] }));
vi.mock("@/lib/gemini", async (original) => ({
  ...(await original<typeof import("@/lib/gemini")>()),
  generateWithFailover: vi.fn(async () => ({ text: "", json: ai.queue.shift(), model: "uji" })),
}));

import { generateWithFailover } from "@/lib/gemini";
import { detectLanguage, matchesLanguage } from "../reply-language";
import { draftReply, replyPrompt } from "../threads-replies";

describe("detectLanguage", () => {
  it.each([
    ["例外対応や最終確認は、確かに任せきりにすると手戻りが増えますよね", "ja"],
    ["ありがとうございます！ 小さく試して根拠を残しておくと", "ja"],
    ["劇情會逐步解鎖可用功能", "zh"],
    ["會喔！", "zh"],
    ["好", null], // satu huruf Han saja: tidak yakin
    ["I agree", "en"],
    ["Yes that's what I mean", "en"],
    ["And yet Claude can do all 4.", "en"],
    ["Nintendo software was pirated from Cargill salt in the 90s", "en"],
    ["iya bener mas", "id"],
    ["Ai nya dihilangkan dulu bre", "id"],
    ["Tu yg PMX tgh buat skang. From MADE IN ke MADE BY.", "id"], // Melayu campur Inggris
    ["@meta.ai coba kasih tau berita yang mevalidasi https://x.co/abc", "id"],
    ["Sip", null],
    ["😂😂", null],
  ])("%s → %s", (text, lang) => {
    expect(detectLanguage(text)).toBe(lang);
  });
});

describe("matchesLanguage", () => {
  it("menolak balasan Indonesia untuk komentar asing, menerima bahasa yang benar", () => {
    expect(matchesLanguage("nah itu kuncinya, porsi mikirnya tetap di kita ya", "ja")).toBe(false);
    expect(matchesLanguage("判断が要る所は自分で握るのが一番ですよね", "ja")).toBe(true);
    expect(matchesLanguage("太棒了，有这种渐进式的解锁过程更有动力", "zh")).toBe(true);
    expect(matchesLanguage("ありがとう", "zh")).toBe(false);
    expect(matchesLanguage("nah makanya, jangan asal ikut tren doang", "en")).toBe(false);
    expect(matchesLanguage("Exactly, chasing trends just for the sake of it never works", "en")).toBe(true);
    expect(matchesLanguage("apa saja", "id")).toBe(true);
    expect(matchesLanguage("whatever", null)).toBe(true);
  });
});

const account = {
  id: "a1",
  threadsUserId: "u1",
  accessToken: "x",
  accessExpiresAt: "2027-01-01T00:00:00",
  needsReconnect: false,
  updatedAt: null,
  username: "rendydev404",
  displayName: "Rendy",
} as unknown as Parameters<typeof replyPrompt>[0]["account"];
const job = (text: string) => ({
  username: "orang",
  text,
  postText: "post",
  brief: "Akun teknologi AI, gaya santai",
  voiceStyle: "gue_lo" as Parameters<typeof replyPrompt>[0]["voiceStyle"],
  autoComment: { author: "orang", comment: "komentar kita" },
  account,
});

describe("replyPrompt", () => {
  it("komentar asing: bahasa diwajibkan dan gaya sapaan gue/lo tidak dipakai", () => {
    const p = replyPrompt(job("例外対応や最終確認は、確かに任せきりにすると手戻りが増えますよね"));
    expect(p).toContain("BAHASA BALASAN (wajib");
    expect(p).toContain("bahasa Jepang");
    expect(p).not.toContain("GAYA SAPAAN");
  });

  it("komentar Indonesia: gaya sapaan tetap, tanpa baris bahasa", () => {
    const p = replyPrompt(job("iya bener mas"));
    expect(p).toContain("GAYA SAPAAN (wajib)");
    expect(p).not.toContain("BAHASA BALASAN");
  });
});

describe("draftReply", () => {
  beforeEach(() => {
    ai.queue = [];
    vi.mocked(generateWithFailover).mockClear();
  });

  it("balasan salah bahasa diminta ulang sekali; yang benar dikirim", async () => {
    ai.queue = [
      { balas: true, teks: "nah makanya, jangan asal ikut tren doang", alasan: "" },
      { balas: true, teks: "Exactly, chasing trends never works", alasan: "" },
    ];
    expect(await draftReply(job("Yes that's what I mean"))).toEqual({ kind: "balas", text: "Exactly, chasing trends never works" });
    const calls = vi.mocked(generateWithFailover).mock.calls;
    expect(calls).toHaveLength(2);
    expect(JSON.stringify(calls[1][0].contents)).toContain("salah bahasa");
  });

  it("tetap salah bahasa setelah diulang: tidak dikirim", async () => {
    ai.queue = [
      { balas: true, teks: "iya bener banget", alasan: "" },
      { balas: true, teks: "setuju sih", alasan: "" },
    ];
    expect(await draftReply(job("劇情會逐步解鎖可用功能"))).toEqual({
      kind: "lewati",
      reason: "Balasan AI tidak berbahasa Mandarin seperti komentarnya.",
    });
  });

  it("komentar Indonesia tidak dicek ulang", async () => {
    ai.queue = [{ balas: true, teks: "selamat ngoding ya bro", alasan: "" }];
    expect(await draftReply(job("iya bener mas"))).toEqual({ kind: "balas", text: "selamat ngoding ya bro" });
    expect(vi.mocked(generateWithFailover).mock.calls).toHaveLength(1);
  });
});

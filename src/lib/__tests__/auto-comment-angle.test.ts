import { describe, expect, it } from "vitest";
import { COMMENT_ANGLES, angleMismatch, pickCommentAngle, type CommentAngle } from "../auto-comment-rules";

describe("sudut komentar", () => {
  it("menyebar ke banyak sudut dan pertanyaan paling jarang", () => {
    const seen = new Map<CommentAngle, number>();
    for (let i = 0; i < 1000; i++) {
      const a = pickCommentAngle([], i / 1000);
      seen.set(a, (seen.get(a) ?? 0) + 1);
    }
    expect([...seen.keys()].sort()).toEqual(Object.keys(COMMENT_ANGLES).sort());
    expect(seen.get("tanya")!).toBeLessThanOrEqual(110);
    expect(seen.get("debat")!).toBeGreaterThan(100);
  });

  it("tidak bertanya lagi bila salah satu dari 3 komentar terakhir sudah bertanya", () => {
    const recent = ["Setuju banget soal ini.", "Lo nemu ide itu dari mana?"];
    for (let i = 0; i < 100; i++) expect(pickCommentAngle(recent, i / 100)).not.toBe("tanya");
  });

  it("menghindari sudut yang sama dengan komentar terakhir", () => {
    for (let i = 0; i < 100; i++) expect(pickCommentAngle([], i / 100, "opini")).not.toBe("opini");
  });

  it("komentar non-tanya yang ditutup tanda tanya terdeteksi", () => {
    expect(angleMismatch("opini", "Menurutku justru sebaliknya, kan?")).toBe(true);
    expect(angleMismatch("opini", "Menurutku justru sebaliknya? 😅")).toBe(true);
    expect(angleMismatch("tanya", "Lo nemu dari mana?")).toBe(false);
    expect(angleMismatch("info", "Gemini Canvas memang bisa bikin prototipe web langsung.")).toBe(false);
  });
});

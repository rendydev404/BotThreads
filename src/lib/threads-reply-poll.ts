/**
 * Polling cadangan untuk balas komentar otomatis.
 *
 * Jalur utama tetap webhook Threads (/api/webhooks/threads). Untuk tech provider, Meta baru mengirim webhook
 * setelah izin lolos App Review, jadi sampai saat itu komentar diambil sendiri dengan hemat:
 * - hanya postingan BotThreads 3 hari terakhir di akun yang balas komentar otomatisnya aktif (sql/044);
 * - makin tua postingannya makin jarang dicek: 5 menit (< 6 jam), 15 menit (< 24 jam), 1 jam (< 3 hari);
 * - akun yang dalam 24 jam terakhir sudah menerima komentar lewat webhook dilewati, jadi polling berhenti
 *   sendiri begitu webhook berjalan;
 * - komentar yang sudah tersimpan disaring dengan satu query, lalu sisanya disimpan lewat jalur webhook yang
 *   sama (dash_reply_webhook_ingest) sehingga aturannya identik.
 * - komentar Auto Komentar yang terkirim 3 hari terakhir ikut dicek (sql/051), dengan jadwal yang sama, supaya
 *   balasan orang untuk komentar kita di postingan orang lain dibalas balik. Ini tidak ikut berhenti saat webhook
 *   akun berjalan, karena Meta belum tentu mengirim webhook untuk balasan di postingan orang lain.
 *   Untuk ID komentar, /conversation selalu kosong, jadi dipakai /replies: balasan langsung untuk komentar kita, lalu
 *   turun ke balasan kita sendiri yang punya balasan (lanjutan obrolan).
 * Jadwal & tanda webhook disimpan di memori proses: setelah restart, postingan cukup dicek sekali lagi.
 */
import { db, rpc, sqlTs, toDate } from "./supabase";
import { accessTokenFor, type AccountRow } from "./threads-publisher";
import { ingestWebhook, type WebhookReply } from "./threads-replies";

const API = "https://graph.threads.net/v1.0";
const FETCH_TIMEOUT_MS = 10_000;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
export const POLL_WINDOW_MS = 72 * HOUR;
/** Akun yang menerima komentar lewat webhook dalam rentang ini tidak di-polling. */
export const WEBHOOK_QUIET_MS = 24 * HOUR;
const MAX_TARGETS = 300;
const MAX_POSTS_PER_RUN = 40;
const CONCURRENCY = 6;
const MAX_PAGES = 2;
const FIELDS = "id,text,username,timestamp,replied_to,root_post,is_reply_owned_by_me,has_replies";
/** Batas panggilan /replies per komentar Auto Komentar (komentar kita + balasan-balasan kita di bawahnya). */
const MAX_REPLY_CALLS = 6;

type Counts = Record<string, number>;
const bump = (c: Counts, k: string, n = 1) => {
  if (n) c[k] = (c[k] ?? 0) + n;
};

/** Jeda cek berikutnya untuk postingan berumur `ageMs`; null = di luar jendela polling. */
export function pollIntervalMs(ageMs: number): number | null {
  if (ageMs < 6 * HOUR) return 5 * MINUTE;
  if (ageMs < 24 * HOUR) return 15 * MINUTE;
  if (ageMs < POLL_WINDOW_MS) return HOUR;
  return null;
}

export interface PollTarget {
  mediaId: string;
  accountId: string;
  postedAt: Date;
  /** "acmt" = komentar Auto Komentar kita (mediaId = ID komentar itu), bukan postingan dashboard. */
  kind?: "acmt";
}

/** Postingan yang waktunya dicek, paling lama terlambat dulu, dibatasi `limit`. */
export function duePolls(
  targets: PollTarget[],
  now: number,
  lastPolled: ReadonlyMap<string, number>,
  webhookSeen: ReadonlyMap<string, number>,
  limit = MAX_POSTS_PER_RUN
): PollTarget[] {
  return targets
    .map((t) => {
      const interval = pollIntervalMs(Math.max(0, now - t.postedAt.getTime()));
      if (interval === null) return null;
      const seen = t.kind === "acmt" ? undefined : webhookSeen.get(t.accountId);
      if (seen !== undefined && now - seen < WEBHOOK_QUIET_MS) return null;
      const dueAt = (lastPolled.get(t.mediaId) ?? 0) + interval;
      return dueAt <= now ? { t, late: now - dueAt } : null;
    })
    .filter((x): x is { t: PollTarget; late: number } => x !== null)
    .sort((a, b) => b.late - a.late)
    .slice(0, limit)
    .map((x) => x.t);
}

const lastPolled = new Map<string, number>();
const webhookSeen = new Map<string, number>();

/** Dipanggil route webhook: akun ini sudah menerima komentar lewat webhook, polling-nya berhenti. */
export function noteWebhookAccounts(accountIds: string[], now = Date.now()): void {
  for (const id of accountIds) webhookSeen.set(id, now);
}

export interface RawReply {
  id?: string;
  text?: string;
  username?: string;
  timestamp?: string;
  replied_to?: { id?: string };
  root_post?: { id?: string };
  is_reply_owned_by_me?: boolean;
  has_replies?: boolean;
}

async function fetchConversation(mediaId: string, token: string): Promise<RawReply[]> {
  const out: RawReply[] = [];
  let url: string | null = `${API}/${mediaId}/conversation?${new URLSearchParams({ fields: FIELDS, access_token: token })}`;
  for (let page = 0; url && page < MAX_PAGES; page++) {
    const res = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), cache: "no-store" });
    const body = (await res.json().catch(() => ({}))) as { data?: RawReply[]; paging?: { next?: string }; error?: { message?: string } };
    if (!res.ok || body.error) throw new Error(body.error?.message || `Threads API error (${res.status})`);
    out.push(...(body.data ?? []));
    url = body.paging?.next ?? null;
  }
  return out;
}

/**
 * Balasan di bawah komentar kita (ID komentar, bukan postingan): /replies untuk komentar itu, lalu untuk tiap balasan
 * kita sendiri yang punya balasan, paling banyak `maxCalls` panggilan. `replied_to` diisi dari induknya bila kosong.
 */
export async function fetchReplyTree(
  commentId: string,
  getReplies: (id: string) => Promise<RawReply[]>,
  maxCalls = MAX_REPLY_CALLS
): Promise<RawReply[]> {
  const out: RawReply[] = [];
  const queue = [commentId];
  for (let calls = 0; queue.length && calls < maxCalls; calls++) {
    const parent = queue.shift() as string;
    for (const r of await getReplies(parent)) {
      const item = r.replied_to?.id ? r : { ...r, replied_to: { id: parent } };
      out.push(item);
      if (item.is_reply_owned_by_me && item.has_replies && item.id) queue.push(item.id);
    }
  }
  return out;
}

async function fetchReplies(id: string, token: string): Promise<RawReply[]> {
  const res = await fetch(`${API}/${id}/replies?${new URLSearchParams({ fields: FIELDS, access_token: token })}`, {
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    cache: "no-store",
  });
  const body = (await res.json().catch(() => ({}))) as { data?: RawReply[]; error?: { message?: string } };
  if (!res.ok || body.error) throw new Error(body.error?.message || `Threads API error (${res.status})`);
  return body.data ?? [];
}

/**
 * Balasan Threads -> bentuk yang sama dengan item webhook. `repliedTo` dikosongkan hanya bila balasan langsung ke
 * postingan induknya; balasan untuk komentar Auto Komentar kita tetap membawa ID komentar itu.
 */
export function toWebhookReply(mediaId: string, r: RawReply, kind?: PollTarget["kind"]): WebhookReply | null {
  if (!r.id || r.is_reply_owned_by_me) return null;
  const root = r.root_post?.id || mediaId;
  const repliedTo = r.replied_to?.id ?? null;
  // Di bawah komentar Auto Komentar, `mediaId` adalah komentar kita, bukan postingan: balasan untuknya wajib membawa
  // repliedTo (dicocokkan ke komentar otomatis), walau /replies tidak mengirim root_post.
  if (kind === "acmt") {
    const at = r.timestamp ? new Date(r.timestamp) : null;
    return {
      mediaId: root,
      commentId: r.id,
      repliedTo: repliedTo && repliedTo !== r.root_post?.id ? repliedTo : null,
      username: (r.username ?? "").trim(),
      text: (r.text ?? "").trim(),
      commentedAt: at && !Number.isNaN(at.getTime()) ? sqlTs(at) : null,
    };
  }
  const at = r.timestamp ? new Date(r.timestamp) : null;
  return {
    mediaId: root,
    commentId: r.id,
    repliedTo: repliedTo && repliedTo !== root ? repliedTo : null,
    username: (r.username ?? "").trim(),
    text: (r.text ?? "").trim(),
    commentedAt: at && !Number.isNaN(at.getTime()) ? sqlTs(at) : null,
  };
}

async function knownCommentIds(ids: string[]): Promise<Set<string>> {
  const known = new Set<string>();
  for (let i = 0; i < ids.length; i += 100) {
    const { data, error } = await db().from("ThreadsComment").select("commentId").in("commentId", ids.slice(i, i + 100));
    if (error) throw new Error(`Supabase: ${error.message}`);
    for (const r of (data ?? []) as { commentId: string }[]) known.add(r.commentId);
  }
  return known;
}

/**
 * Di bawah komentar Auto Komentar, hanya balasan yang ditujukan ke komentar kita atau ke balasan kita sendiri
 * yang diteruskan (obrolan orang lain di bawahnya tidak perlu dikirim ke database tiap putaran).
 */
export function repliesToMe(rootId: string, raw: RawReply[]): RawReply[] {
  const mine = new Set([rootId, ...raw.filter((r) => r.is_reply_owned_by_me && r.id).map((r) => r.id as string)]);
  return raw.filter((r) => !r.is_reply_owned_by_me && !!r.replied_to?.id && mine.has(r.replied_to.id));
}

const missingSchema = (err: unknown) =>
  /dash_reply_poll_targets|dash_acmt_reply_poll_targets|PGRST202|42883/.test(err instanceof Error ? err.message : String(err));

type TargetRow = { mediaId: string; accountId: string; postedAt: string };

/** Komentar Auto Komentar yang perlu dicek; sql/051 belum dipasang = kosong, polling postingan tetap jalan. */
async function acmtTargets(since: Date, counts: Counts): Promise<TargetRow[]> {
  try {
    return await rpc<TargetRow[]>("dash_acmt_reply_poll_targets", { p_since: sqlTs(since), p_limit: MAX_TARGETS });
  } catch (err) {
    if (!missingSchema(err)) throw err;
    bump(counts, "pollingAutoKomentarBelumDipasang");
    return [];
  }
}

/** Satu putaran polling; dipanggil penerbit sebelum runReplies. */
export async function runReplyPolling(now: Date, deadline: number, counts: Counts): Promise<void> {
  const since = new Date(now.getTime() - POLL_WINDOW_MS);
  let rows: TargetRow[];
  let acmt: TargetRow[];
  try {
    [rows, acmt] = await Promise.all([
      rpc<TargetRow[]>("dash_reply_poll_targets", { p_since: sqlTs(since), p_limit: MAX_TARGETS }),
      acmtTargets(since, counts),
    ]);
  } catch (err) {
    if (missingSchema(err)) return bump(counts, "pollingBelumDipasang");
    throw err;
  }
  const due = duePolls(
    [
      ...rows.map((r): PollTarget => ({ mediaId: r.mediaId, accountId: r.accountId, postedAt: toDate(r.postedAt) })),
      ...acmt.map((r): PollTarget => ({ mediaId: r.mediaId, accountId: r.accountId, postedAt: toDate(r.postedAt), kind: "acmt" })),
    ],
    now.getTime(),
    lastPolled,
    webhookSeen
  );
  // Buang jadwal postingan yang sudah keluar dari jendela supaya peta tidak tumbuh terus.
  const live = new Set([...rows, ...acmt].map((r) => r.mediaId));
  for (const id of lastPolled.keys()) if (!live.has(id)) lastPolled.delete(id);
  if (!due.length) return;

  const accountIds = [...new Set(due.map((t) => t.accountId))];
  const { data, error } = await db()
    .from("ThreadsAccount")
    .select("id, threadsUserId, accessToken, accessExpiresAt, needsReconnect, updatedAt")
    .in("id", accountIds);
  if (error) throw new Error(`Supabase: ${error.message}`);
  const accounts = new Map(((data ?? []) as AccountRow[]).map((a) => [a.id, a]));
  const tokens = new Map<string, string | null>();

  let next = 0;
  const worker = async () => {
    while (next < due.length && Date.now() < deadline) {
      const t = due[next++];
      const account = accounts.get(t.accountId);
      if (!account) continue;
      if (!tokens.has(account.id)) tokens.set(account.id, await accessTokenFor(account, now).catch(() => null));
      const token = tokens.get(account.id);
      if (!token) continue;
      try {
        const fetched =
          t.kind === "acmt"
            ? await fetchReplyTree(t.mediaId, (id) => fetchReplies(id, token))
            : await fetchConversation(t.mediaId, token);
        lastPolled.set(t.mediaId, Date.now());
        bump(counts, t.kind === "acmt" ? "pollingAutoKomentar" : "pollingPostingan");
        const raw = t.kind === "acmt" ? repliesToMe(t.mediaId, fetched) : fetched;
        const items = raw.map((r) => toWebhookReply(t.mediaId, r, t.kind)).filter((x): x is WebhookReply => x !== null);
        if (!items.length) continue;
        const known = await knownCommentIds(items.map((i) => i.commentId));
        const fresh = items.filter((i) => !known.has(i.commentId));
        if (fresh.length) await ingestWebhook(fresh, now, counts);
        bump(counts, "pollingKomentarBaru", fresh.length);
      } catch (err) {
        // Satu postingan gagal (dihapus, izin dicabut) tidak menghentikan yang lain; dicoba lagi sesuai jadwal.
        lastPolled.set(t.mediaId, Date.now());
        bump(counts, "pollingGagal");
        console.warn(`[reply-poll] ${t.mediaId}:`, err instanceof Error ? err.message : err);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, due.length) }, worker));
}

-- =============================================================================
-- Auto Komentar membalas balik: bila ada yang membalas komentar otomatis kita (di postingan orang lain),
-- balasan itu masuk antrean balas komentar yang sama (ThreadsComment, src/lib/threads-replies.ts) lalu dibalas
-- AI dengan konteks postingan + komentar kita. Lanjutan obrolannya ikut dibalas, paling banyak 5 putaran
-- (max_depth sama dengan sql/025), dengan jeda 20 detik dan batas harian akun yang sama.
--
-- Saklarnya mengikuti Auto Komentar, bukan saklar balas komentar postingan sendiri: menyala bila mode Auto
-- Komentar akun bukan MATI dan saklar Auto Komentar workspace aktif (dash_acmt_reply_on).
--
-- Sumber balasan:
--   * polling (src/lib/threads-reply-poll.ts): komentar otomatis TERKIRIM 3 hari terakhir
--     (dash_acmt_reply_poll_targets), satu panggilan /conversation per komentar;
--   * webhook "replies" bila Meta mengirimkannya (root_post = postingan orang lain, replied_to = komentar kita).
--
-- ADITIF dan idempoten. Prasyarat: sql/025, sql/043, sql/046. Jalankan MANUAL (atau npm run db:migrate).
-- - dash_reply_webhook_ingest: sama dengan sql/025, ditambah jalur Auto Komentar bila bukan postingan dashboard.
-- - dash_reply_claim         : sama dengan sql/025, saklar per jenis + konteks 'autoComment'.
-- - dash_reply_overview      : sama dengan sql/046, tautan komentar Auto Komentar + penanda 'autoComment'.
-- =============================================================================

ALTER TABLE "ThreadsComment" ADD COLUMN IF NOT EXISTS "autoCommentId" text;
-- Balasan untuk komentar otomatis tidak punya postingan dashboard.
ALTER TABLE "ThreadsComment" ALTER COLUMN "dispatchId" DROP NOT NULL;
ALTER TABLE "ThreadsComment" ALTER COLUMN "postId" DROP NOT NULL;

-- Mencocokkan replied_to ke komentar otomatis yang sudah terkirim.
CREATE INDEX IF NOT EXISTS "BtAutoCommentTarget_replyId_idx" ON "BtAutoCommentTarget" ("replyId") WHERE "replyId" IS NOT NULL;
-- Target polling: komentar otomatis terkirim terbaru.
CREATE INDEX IF NOT EXISTS "BtAutoCommentTarget_kirim_baru_idx" ON "BtAutoCommentTarget" ("sentAt" DESC)
  WHERE status = 'TERKIRIM' AND "replyId" IS NOT NULL;

-- Balas balik Auto Komentar menyala untuk akun ini?
CREATE OR REPLACE FUNCTION dash_acmt_reply_on(p_account text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT EXISTS (
    SELECT 1 FROM "BtAutoCommentSetting" s
    JOIN "BtAutoCommentConfig" c ON c."workspaceId" = s."workspaceId" AND c.aktif
    WHERE s."accountId" = p_account AND s.mode <> 'MATI')
$$;

-- Komentar otomatis yang balasannya perlu dicek (hanya membaca). "mediaId" = ID komentar kita.
CREATE OR REPLACE FUNCTION dash_acmt_reply_poll_targets(p_since timestamp, p_limit integer)
RETURNS TABLE ("mediaId" text, "accountId" text, "postedAt" timestamp)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT t."replyId", t."accountId", t."sentAt"
  FROM "BtAutoCommentTarget" t
  JOIN "ThreadsAccount" ta ON ta.id = t."accountId" AND NOT ta."needsReconnect"
  WHERE t.status = 'TERKIRIM' AND t."replyId" IS NOT NULL AND t."sentAt" >= p_since
    AND dash_acmt_reply_on(t."accountId")
  ORDER BY t."sentAt" DESC
  LIMIT LEAST(GREATEST(p_limit, 1), 500);
$$;

-- p_item: {mediaId, commentId, repliedTo?, username, text, commentedAt}.
-- Hasil: { status: OK | DUPLIKAT | BUKAN_POSTINGAN | BUKAN_BALASAN_KITA | SENDIRI | MATI, accountId? }
CREATE OR REPLACE FUNCTION dash_reply_webhook_ingest(p_item jsonb, p_now timestamp) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  max_depth CONSTANT smallint := 4;  -- AI membalas paling banyak 5 kali dalam satu obrolan
  v_replied text := NULLIF(p_item->>'repliedTo', '');
  v_dispatch text;
  v_post text;
  v_account text;
  v_ws text;
  v_username text;
  v_acmt text;
  v_parent text;
  v_depth smallint := 0;
  v_on boolean;
  v_status text;
  v_error text;
  n integer;
BEGIN
  SELECT d.id, d."postId", ta.id, ta."workspaceId", ta.username
    INTO v_dispatch, v_post, v_account, v_ws, v_username
  FROM "PostDispatch" d
  JOIN "ScheduledPost" p ON p.id = d."postId" AND p.source = 'DASHBOARD_AI'
  JOIN "SocialAccount" sa ON sa.id = d."socialAccountId"
  JOIN "ThreadsAccount" ta ON ta.id = sa."threadsAccountId"
  WHERE d."platformPostId" = p_item->>'mediaId' AND d.publisher = 'THREADS' AND d.status = 'TERBIT'
  LIMIT 1;

  IF v_account IS NOT NULL THEN
    -- Postingan dashboard (sama dengan sql/025).
    IF lower(COALESCE(p_item->>'username', '')) = lower(COALESCE(v_username, '')) THEN
      RETURN jsonb_build_object('status', 'SENDIRI', 'accountId', v_account);
    END IF;
    IF v_replied IS NOT NULL AND v_replied <> p_item->>'mediaId' THEN
      SELECT c.id, c.depth + 1 INTO v_parent, v_depth
      FROM "ThreadsComment" c
      WHERE c."replyId" = v_replied AND c."accountId" = v_account
      LIMIT 1;
      IF v_parent IS NULL THEN RETURN jsonb_build_object('status', 'BUKAN_BALASAN_KITA', 'accountId', v_account); END IF;
    END IF;
    v_on := dash_reply_on(v_account);
  ELSE
    -- Auto Komentar: balasan untuk komentar otomatis kita, atau untuk balasan AI lanjutannya.
    IF v_replied IS NULL THEN RETURN jsonb_build_object('status', 'BUKAN_POSTINGAN'); END IF;
    SELECT t.id, ta.id, ta."workspaceId", ta.username INTO v_acmt, v_account, v_ws, v_username
    FROM "BtAutoCommentTarget" t JOIN "ThreadsAccount" ta ON ta.id = t."accountId"
    WHERE t."replyId" = v_replied AND t.status = 'TERKIRIM'
    LIMIT 1;
    IF v_account IS NULL THEN
      SELECT c."autoCommentId", c.id, c.depth + 1, ta.id, ta."workspaceId", ta.username
        INTO v_acmt, v_parent, v_depth, v_account, v_ws, v_username
      FROM "ThreadsComment" c JOIN "ThreadsAccount" ta ON ta.id = c."accountId"
      WHERE c."replyId" = v_replied AND c."autoCommentId" IS NOT NULL
      LIMIT 1;
      IF v_account IS NULL THEN RETURN jsonb_build_object('status', 'BUKAN_POSTINGAN'); END IF;
    END IF;
    IF lower(COALESCE(p_item->>'username', '')) = lower(COALESCE(v_username, '')) THEN
      RETURN jsonb_build_object('status', 'SENDIRI', 'accountId', v_account);
    END IF;
    v_on := dash_acmt_reply_on(v_account);
  END IF;

  IF NOT v_on THEN RETURN jsonb_build_object('status', 'MATI', 'accountId', v_account); END IF;

  IF btrim(COALESCE(p_item->>'text', '')) = '' THEN
    v_status := 'DILEWATI'; v_error := 'Komentar tanpa teks.';
  ELSIF v_depth > max_depth THEN
    v_status := 'DILEWATI'; v_error := 'Obrolan sudah panjang, tidak dibalas lagi.';
  ELSE
    v_status := 'BARU';
  END IF;

  INSERT INTO "ThreadsComment" ("workspaceId", "accountId", "dispatchId", "postId", "autoCommentId", "mediaId", "commentId",
                                "parentId", depth, username, text, "commentedAt", status, error, "createdAt", "updatedAt")
  VALUES (v_ws, v_account, v_dispatch, v_post, v_acmt, p_item->>'mediaId', p_item->>'commentId', v_parent, v_depth,
          NULLIF(p_item->>'username', ''), LEFT(COALESCE(p_item->>'text', ''), 1000),
          COALESCE((p_item->>'commentedAt')::timestamp, p_now), v_status, v_error, p_now, p_now)
  ON CONFLICT ("commentId") DO NOTHING;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN jsonb_build_object('status', CASE WHEN n = 1 THEN 'OK' ELSE 'DUPLIKAT' END, 'accountId', v_account);
END
$$;

-- Sama dengan sql/025: saklar dipilih per jenis komentar, dan balasan Auto Komentar membawa konteks
-- 'autoComment' {author, comment} (postingan orang lain + komentar kita) dengan postText = potongan postingannya.
CREATE OR REPLACE FUNCTION dash_reply_claim(p_now timestamp, p_limit integer, p_gap_sec integer, p_cap integer) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_out jsonb;
  v_day timestamp := date_trunc('day', p_now + interval '7 hours') - interval '7 hours';
BEGIN
  UPDATE "ThreadsComment" SET status = 'BARU', "lockedAt" = NULL, "updatedAt" = p_now
  WHERE status = 'MENULIS' AND "lockedAt" < p_now - interval '10 minutes';

  WITH ready AS (
    SELECT DISTINCT ON (c."accountId") c.id
    FROM "ThreadsComment" c
    WHERE c.status = 'BARU'
      AND CASE WHEN c."autoCommentId" IS NULL THEN dash_reply_on(c."accountId") ELSE dash_acmt_reply_on(c."accountId") END
      AND NOT EXISTS (SELECT 1 FROM "ThreadsComment" x
                      WHERE x."accountId" = c."accountId" AND x.status = 'DIBALAS'
                        AND x."repliedAt" > p_now - make_interval(secs => p_gap_sec))
      AND (SELECT count(*) FROM "ThreadsComment" x
           WHERE x."accountId" = c."accountId" AND x.status = 'DIBALAS' AND x."repliedAt" >= v_day) < p_cap
    ORDER BY c."accountId", c."commentedAt", c.id
  ), pick AS (
    SELECT c.id FROM "ThreadsComment" c JOIN ready r ON r.id = c.id
    ORDER BY c."commentedAt", c.id
    LIMIT LEAST(GREATEST(COALESCE(p_limit, 5), 1), 30)
    FOR UPDATE OF c SKIP LOCKED
  ), u AS (
    UPDATE "ThreadsComment" c SET status = 'MENULIS', "lockedAt" = p_now, attempts = c.attempts + 1, "updatedAt" = p_now
    FROM pick WHERE c.id = pick.id AND c.status = 'BARU'
    RETURNING c.*
  )
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
           'id', u.id, 'workspaceId', u."workspaceId", 'accountId', u."accountId", 'commentId', u."commentId",
           'username', u.username, 'text', u.text, 'attempts', u.attempts, 'postText', COALESCE(p.caption, t.excerpt),
           'autoComment', CASE WHEN u."autoCommentId" IS NOT NULL
                            THEN jsonb_build_object('author', t."authorUsername", 'comment', t."replyText") END,
           'brief', ac.brief, 'voiceStyle', ac."voiceStyle", 'history', COALESCE(h.items, '[]'::jsonb),
           'account', jsonb_build_object('id', ta.id, 'username', ta.username, 'displayName', ta."displayName",
             'threadsUserId', ta."threadsUserId", 'accessToken', ta."accessToken", 'accessExpiresAt', ta."accessExpiresAt",
             'needsReconnect', ta."needsReconnect", 'updatedAt', ta."updatedAt"))), '[]'::jsonb)
  INTO v_out
  FROM u
  JOIN "ThreadsAccount" ta ON ta.id = u."accountId"
  LEFT JOIN "ScheduledPost" p ON p.id = u."postId"
  LEFT JOIN "BtAutoCommentTarget" t ON t.id = u."autoCommentId"
  LEFT JOIN "AutopilotConfig" ac ON ac."accountId" = u."accountId"
  LEFT JOIN LATERAL (
    WITH RECURSIVE chain AS (
      SELECT c.id, c."parentId", c.username, c.text, c."replyText", c.depth
      FROM "ThreadsComment" c WHERE c.id = u."parentId"
      UNION ALL
      SELECT c.id, c."parentId", c.username, c.text, c."replyText", c.depth
      FROM "ThreadsComment" c JOIN chain ON c.id = chain."parentId"
      WHERE chain.depth > 0
    )
    SELECT jsonb_agg(jsonb_build_object('username', chain.username, 'text', chain.text, 'replyText', chain."replyText")
                     ORDER BY chain.depth) AS items
    FROM chain
  ) h ON true;
  RETURN v_out;
END
$$;

-- Sama dengan sql/046; balasan untuk komentar otomatis menautkan ke komentar kita dan ditandai 'autoComment'.
CREATE OR REPLACE FUNCTION dash_reply_overview(p_account_ids text[], p_limit integer, p_now timestamp) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT jsonb_build_object(
    'settings', COALESCE((SELECT jsonb_object_agg(a, dash_reply_on(a)) FROM unnest(p_account_ids) a), '{}'::jsonb),
    'counts', (SELECT jsonb_build_object(
                 'dibalas7', count(*) FILTER (WHERE status = 'DIBALAS' AND "repliedAt" >= p_now - interval '7 days'),
                 'menunggu', count(*) FILTER (WHERE status IN ('BARU', 'MENULIS')),
                 'dilewati7', count(*) FILTER (WHERE status = 'DILEWATI' AND "updatedAt" >= p_now - interval '7 days'),
                 'gagal7', count(*) FILTER (WHERE status = 'GAGAL' AND "updatedAt" >= p_now - interval '7 days'))
               FROM "ThreadsComment" WHERE "accountId" = ANY(p_account_ids) AND "createdAt" >= p_now - interval '30 days'),
    'items', COALESCE((SELECT jsonb_agg(to_jsonb(t) ORDER BY t."createdAt" DESC, t.id DESC) FROM (
               SELECT c.id, c."accountId", c.username, c.text, c."commentedAt", c.status, c."replyText", c.error,
                      c."repliedAt", c."createdAt", c."parentId", c.depth, c.hidden, c."manualReply",
                      COALESCE(d."releaseUrl", a."replyPermalink") AS "releaseUrl",
                      (c."autoCommentId" IS NOT NULL) AS "autoComment"
               FROM "ThreadsComment" c
               LEFT JOIN "PostDispatch" d ON d.id = c."dispatchId"
               LEFT JOIN "BtAutoCommentTarget" a ON a.id = c."autoCommentId"
               WHERE c."accountId" = ANY(p_account_ids)
               ORDER BY c."createdAt" DESC, c.id DESC
               LIMIT LEAST(GREATEST(COALESCE(p_limit, 50), 1), 200)) t), '[]'::jsonb))
$$;

REVOKE ALL ON FUNCTION dash_acmt_reply_on(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION dash_acmt_reply_on(text) TO service_role;
REVOKE ALL ON FUNCTION dash_acmt_reply_poll_targets(timestamp, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION dash_acmt_reply_poll_targets(timestamp, integer) TO service_role;
REVOKE ALL ON FUNCTION dash_reply_webhook_ingest(jsonb, timestamp) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION dash_reply_webhook_ingest(jsonb, timestamp) TO service_role;
REVOKE ALL ON FUNCTION dash_reply_claim(timestamp, integer, integer, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION dash_reply_claim(timestamp, integer, integer, integer) TO service_role;
REVOKE ALL ON FUNCTION dash_reply_overview(text[], integer, timestamp) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION dash_reply_overview(text[], integer, timestamp) TO service_role;

NOTIFY pgrst, 'reload schema';

/**
 * Pengisi celah katalog AnimeHub.
 *
 * Dua masalah terbesar di katalog:
 *   1. Episode yang sudah ada di database tetapi belum terverifikasi
 *      (`episodes.status = 'PENDING'`) -> antrekan job `verify`.
 *   2. Judul yang episode tertautnya kurang dari total episode resmi
 *      -> antrekan job `detail` supaya daftar episode diambil ulang.
 *
 * Semua antrean memakai dedupe key bertanggal harian sehingga skrip aman
 * dijalankan berulang tiap jam tanpa membanjiri tabel jobs.
 *
 * Usage:
 *   npx tsx scripts/queue-episode-gaps.ts            # dry run
 *   npx tsx scripts/queue-episode-gaps.ts --apply    # enqueue
 *
 * Env:
 *   GAP_LIMIT       maksimum kandidat per jenis (default 120)
 *   GAP_DETAIL=0    lewati antrean detail
 *   GAP_VERIFY=0    lewati antrean verify
 */
import { randomBytes } from "node:crypto";
import { createAnimeHubTursoClient } from "../src/lib/animehub/turso/client";

const apply = process.argv.includes("--apply");
const limit = Math.max(1, Number(process.env.GAP_LIMIT ?? 120));
const doVerify = process.env.GAP_VERIFY !== "0";
const doDetail = process.env.GAP_DETAIL !== "0";
const dayKey = new Date().toISOString().slice(0, 10);
const now = Date.now();

const client = createAnimeHubTursoClient();

type VerifyCandidate = {
  episodeId: string;
  animeId: string;
  sourceKey: string;
  pageUrl: string;
};

type DetailCandidate = {
  animeId: string;
  title: string;
  failed: number;
  sourceKey: string;
  sourceAnimeKey: string;
  sourceStatus: string;
};

async function verifyCandidates(): Promise<VerifyCandidate[]> {
  const res = await client.execute({
    sql: `SELECT e.id AS episode_id, e.anime_id, es.source_key, es.page_url
          FROM episodes e
          JOIN episode_sources es ON es.episode_id = e.id
          JOIN anime a ON a.id = e.anime_id
          WHERE e.status = 'PENDING'
            AND COALESCE(es.page_url, '') <> ''
            AND a.publication_status IN ('HIDDEN', 'PLAYABLE')
            AND COALESCE(a.content_policy, 'allowed') <> 'blocked'
          ORDER BY (CASE WHEN a.publication_status = 'HIDDEN' THEN 0 ELSE 1 END), e.updated_at ASC
          LIMIT ?`,
    args: [limit * 3],
  });

  const seen = new Set<string>();
  const out: VerifyCandidate[] = [];
  for (const row of res.rows) {
    const episodeId = String(row.episode_id);
    if (seen.has(episodeId)) continue;
    seen.add(episodeId);
    out.push({
      episodeId,
      animeId: String(row.anime_id),
      sourceKey: String(row.source_key),
      pageUrl: String(row.page_url),
    });
    if (out.length >= limit) break;
  }
  return out;
}

async function detailCandidates(): Promise<DetailCandidate[]> {
  const res = await client.execute({
    sql: `SELECT * FROM (
            SELECT a.id AS anime_id, a.title AS title, a.total_episodes AS total_episodes,
                   a.source_status AS source_status,
                   (SELECT COUNT(*) FROM episodes e
                     WHERE e.anime_id = a.id AND e.is_special = 0 AND e.number IS NOT NULL) AS regular,
                   (SELECT COUNT(*) FROM episodes e
                     WHERE e.anime_id = a.id AND e.is_special = 0 AND e.number IS NOT NULL
                       AND e.status = 'VERIFIED') AS verified
            FROM anime a
            WHERE a.publication_status IN ('HIDDEN', 'PLAYABLE')
              AND COALESCE(a.content_policy, 'allowed') <> 'blocked'
          ) t
          WHERE t.regular = 0
             OR (t.total_episodes IS NOT NULL AND t.total_episodes > 0
                 AND t.verified < t.total_episodes)
          ORDER BY CASE WHEN t.regular = 0 THEN 0 ELSE 1 END,
                   (t.total_episodes - t.verified) ASC, t.anime_id ASC
          LIMIT ?`,
    args: [limit * 2],
  });

  const out: DetailCandidate[] = [];
  for (const row of res.rows) {
    const animeId = String(row.anime_id);
    const src = await client.execute({
      sql: `SELECT source_key, source_anime_key FROM anime_sources
            WHERE anime_id = ? ORDER BY source_key ASC LIMIT 1`,
      args: [animeId],
    });
    const sourceRow = src.rows[0];
    if (!sourceRow) continue;
    out.push({
      animeId,
      title: String(row.title ?? ""),
      failed: Number(row.total_episodes ?? 0) - Number(row.verified ?? 0),
      sourceKey: String(sourceRow.source_key),
      sourceAnimeKey: String(sourceRow.source_anime_key),
      sourceStatus: String(row.source_status ?? "ONGOING"),
    });
    if (out.length >= limit) break;
  }
  return out;
}

async function enqueue(
  sourceKey: string,
  type: "verify" | "detail",
  payload: Record<string, unknown>,
  dedupeKey: string,
): Promise<boolean> {
  const res = await client.execute({
    sql: `INSERT INTO jobs (
            id, source_key, type, status, payload, dedupe_key, attempts,
            next_run_at, created_at, updated_at
          ) VALUES (?,?,?,?,?,?,?,?,?,?)
          ON CONFLICT(dedupe_key) DO NOTHING
          RETURNING id`,
    args: [
      `jb${randomBytes(12).toString("hex")}`,
      sourceKey,
      type,
      "QUEUED",
      JSON.stringify(payload),
      dedupeKey,
      0,
      now,
      now,
      now,
    ],
  });
  return res.rows.length > 0;
}

const verifyList = doVerify ? await verifyCandidates() : [];
const detailList = doDetail ? await detailCandidates() : [];

console.log(
  JSON.stringify({
    mode: apply ? "apply" : "dry-run",
    dayKey,
    verifyCandidates: verifyList.length,
    detailCandidates: detailList.length,
    detailGap: detailList.reduce((sum, item) => sum + item.failed, 0),
    sampleDetail: detailList.slice(0, 5).map((item) => ({ title: item.title, missing: item.failed })),
  }),
);

if (!apply) {
  console.log("Dry run. Tambahkan --apply untuk mengantrekan job.");
} else {
  let verifyCreated = 0;
  for (const item of verifyList) {
    const created = await enqueue(
      item.sourceKey,
      "verify",
      {
        animeId: item.animeId,
        episodeId: item.episodeId,
        sourceEpisodeUrl: item.pageUrl,
      },
      `verify:gap:${item.episodeId}:${dayKey}`,
    );
    if (created) verifyCreated += 1;
  }

  let detailCreated = 0;
  for (const item of detailList) {
    const created = await enqueue(
      item.sourceKey,
      "detail",
      {
        sourceAnimeKey: item.sourceAnimeKey,
        fallbackStatus: item.sourceStatus,
      },
      `detail:gap:${item.animeId}:${dayKey}`,
    );
    if (created) detailCreated += 1;
  }

  console.log(JSON.stringify({ verifyCreated, detailCreated }));
}

client.close();

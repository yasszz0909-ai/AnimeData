/**
 * Antrekan verifikasi "mirror" untuk episode yang sudah punya satu stream.
 *
 * Tujuannya membuat satu episode punya beberapa stream (dari sumber berbeda)
 * supaya penonton bisa berganti server kalau ada yang lambat atau rusak.
 * Hanya sumber yang belum punya stream aktif yang diantrekan, dan dedupe
 * key bertanggal harian menjaga agar tidak membanjiri tabel jobs.
 *
 * Usage:
 *   npx tsx scripts/queue-mirrors.ts            # dry run
 *   npx tsx scripts/queue-mirrors.ts --apply    # enqueue
 *
 * Env: MIRROR_LIMIT (default 120)
 */
import { randomBytes } from "node:crypto";
import { createAnimeHubTursoClient } from "../src/lib/animehub/turso/client";

const apply = process.argv.includes("--apply");
const limit = Math.max(1, Number(process.env.MIRROR_LIMIT ?? 120));
const dayKey = new Date().toISOString().slice(0, 10);
const now = Date.now();
const client = createAnimeHubTursoClient();

type MirrorCandidate = {
  episodeId: string;
  animeId: string;
  sourceKey: string;
  pageUrl: string;
};

const res = await client.execute({
  sql: `SELECT e.id AS episode_id, e.anime_id, es.source_key, es.page_url
        FROM episodes e
        JOIN episode_sources es ON es.episode_id = e.id
        JOIN anime a ON a.id = e.anime_id
        WHERE e.status = 'VERIFIED'
          AND COALESCE(es.page_url, '') <> ''
          AND (SELECT COUNT(*) FROM streams s
                WHERE s.episode_id = e.id AND s.stale_at IS NULL) = 1
          AND NOT EXISTS (
            SELECT 1 FROM streams s2
            WHERE s2.episode_id = e.id AND s2.source_key = es.source_key
              AND s2.stale_at IS NULL
          )
          AND a.publication_status = 'PLAYABLE'
          AND COALESCE(a.content_policy, 'allowed') <> 'blocked'
        ORDER BY e.updated_at ASC
        LIMIT ?`,
  args: [limit * 3],
});

const seen = new Set<string>();
const candidates: MirrorCandidate[] = [];
for (const row of res.rows) {
  const episodeId = String(row.episode_id);
  const sourceKey = String(row.source_key);
  const key = `${episodeId}:${sourceKey}`;
  if (seen.has(key)) continue;
  seen.add(key);
  candidates.push({
    episodeId,
    animeId: String(row.anime_id),
    sourceKey,
    pageUrl: String(row.page_url),
  });
  if (candidates.length >= limit) break;
}

console.log(
  JSON.stringify({
    mode: apply ? "apply" : "dry-run",
    dayKey,
    limit,
    candidates: candidates.length,
    sample: candidates.slice(0, 5).map((item) => `${item.episodeId}:${item.sourceKey}`),
  }),
);

let created = 0;
if (apply) {
  for (const item of candidates) {
    const inserted = await client.execute({
      sql: `INSERT INTO jobs (
              id, source_key, type, status, payload, dedupe_key, attempts,
              next_run_at, created_at, updated_at
            ) VALUES (?,?,?,?,?,?,?,?,?,?)
            ON CONFLICT(dedupe_key) DO NOTHING
            RETURNING id`,
      args: [
        `jb${randomBytes(12).toString("hex")}`,
        item.sourceKey,
        "verify",
        "QUEUED",
        JSON.stringify({
          animeId: item.animeId,
          episodeId: item.episodeId,
          sourceEpisodeUrl: item.pageUrl,
        }),
        `verify:mirror:${item.episodeId}:${item.sourceKey}:${dayKey}`,
        0,
        now,
        now,
        now,
      ],
    });
    if (inserted.rows.length > 0) created += 1;
  }
  console.log(JSON.stringify({ created }));
} else {
  console.log("Dry run. Tambahkan --apply untuk mengantrekan job.");
}

client.close();

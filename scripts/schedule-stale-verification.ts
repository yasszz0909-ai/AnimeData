/**
 * Verifikasi ulang berkala untuk episode PLAYABLE yang sudah lama tidak dicek.
 *
 * `refresh-expired-streams.ts` hanya menangani stream yang sudah kedaluwarsa.
 * Skrip ini memastikan episode yang sudah terverifikasi tetap dicek ulang
 * (mis. mirror mati diam-diam) setelah STALE_DAYS hari.
 *
 * Usage:
 *   npx tsx scripts/schedule-stale-verification.ts          # dry run
 *   npx tsx scripts/schedule-stale-verification.ts --apply  # enqueue
 *
 * Env:
 *   STALE_LIMIT  maksimum job per run (default 200)
 *   STALE_DAYS   umur verifikasi sebelum dicek ulang (default 14)
 */
import { randomBytes } from "node:crypto";
import { createAnimeHubTursoClient } from "../src/lib/animehub/turso/client";

const apply = process.argv.includes("--apply");
const limit = Math.max(1, Number(process.env.STALE_LIMIT ?? 200));
const days = Math.max(1, Number(process.env.STALE_DAYS ?? 14));
const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
const dayKey = new Date().toISOString().slice(0, 10);

const client = createAnimeHubTursoClient();

const result = await client.execute({
  sql: `SELECT e.id AS episode_id, e.anime_id, e.episode_key,
               e.verified_at, es.source_key, es.page_url
        FROM episodes e
        JOIN episode_sources es ON es.episode_id = e.id
        JOIN anime a ON a.id = e.anime_id
        WHERE e.status = 'VERIFIED'
          AND e.verified_at IS NOT NULL
          AND e.verified_at <= ?
          AND a.publication_status = 'PLAYABLE'
          AND COALESCE(a.content_policy, 'allowed') <> 'blocked'
        ORDER BY e.verified_at ASC
        LIMIT ?`,
  args: [cutoff, limit * 4],
});

type Candidate = {
  episodeId: string;
  animeId: string;
  sourceKey: string;
  pageUrl: string;
};
const seen = new Set<string>();
const candidates: Candidate[] = [];
for (const row of result.rows) {
  const episodeId = String(row.episode_id);
  if (seen.has(episodeId)) continue;
  seen.add(episodeId);
  candidates.push({
    episodeId,
    animeId: String(row.anime_id),
    sourceKey: String(row.source_key),
    pageUrl: String(row.page_url),
  });
  if (candidates.length >= limit) break;
}

console.log(
  JSON.stringify({
    mode: apply ? "apply" : "dry-run",
    cutoff: new Date(cutoff).toISOString(),
    candidates: candidates.length,
    limit,
  }),
);

if (!apply) {
  console.log("Dry run. Tambahkan --apply untuk enqueue job verify.");
} else {
  let created = 0;
  const now = Date.now();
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
        `verify:stale:${item.episodeId}:${dayKey}`,
        0,
        now,
        now,
        now,
      ],
    });
    created += inserted.rows.length;
  }
  console.log(JSON.stringify({ created }));
}

client.close();

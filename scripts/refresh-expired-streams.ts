/**
 * Refresh expired direct streams.
 *
 * Signed media URLs (filedon R2, kuramanime, etc.) expire after a short TTL.
 * This scans PLAYABLE titles for direct streams whose expires_at has passed and
 * enqueues one verify job per (episode, source) so the worker re-resolves a
 * fresh URL.
 *
 * Usage:
 *   npx tsx scripts/refresh-expired-streams.ts          # dry run (counts only)
 *   npx tsx scripts/refresh-expired-streams.ts --apply  # enqueue verify jobs
 *
 * Env:
 *   REFRESH_LIMIT  max jobs to enqueue per run (default 300)
 *   REFRESH_SOURCE optional source_key filter
 */
import { randomBytes } from "node:crypto";
import { createAnimeHubTursoClient } from "../src/lib/animehub/turso/client";

const apply = process.argv.includes("--apply");
const limit = Math.max(1, Number(process.env.REFRESH_LIMIT ?? 300));
const sourceFilter = process.env.REFRESH_SOURCE?.trim().toLowerCase() || null;

const client = createAnimeHubTursoClient();

const expiredResult = await client.execute({
  sql: `SELECT s.episode_id, s.anime_id, s.source_key, MIN(s.expires_at) AS expires_at,
               a.slug, e.episode_key
        FROM streams s
        JOIN anime a ON a.id = s.anime_id
        JOIN episodes e ON e.id = s.episode_id
        WHERE s.stale_at IS NULL
          AND s.playback_mode = 'direct'
          AND s.expires_at <= ?
          AND s.embed_url IS NULL
          AND a.publication_status = 'PLAYABLE'
          AND COALESCE(a.content_policy, 'allowed') <> 'blocked'
        GROUP BY s.episode_id, s.source_key, s.anime_id, a.slug, e.episode_key`,
  args: [Date.now()],
});

type Pair = {
  animeId: string;
  episodeId: string;
  episodeKey: string;
  sourceKey: string;
  slug: string;
  pageUrl: string;
  expiredAt: number;
};

const byPair = new Map<string, Pair>();
const pending: Array<Omit<Pair, "pageUrl">> = [];
for (const row of expiredResult.rows) {
  const sourceKey = String(row.source_key);
  if (sourceFilter && sourceKey.toLowerCase() !== sourceFilter) continue;
  pending.push({
    animeId: String(row.anime_id),
    episodeId: String(row.episode_id),
    episodeKey: String(row.episode_key),
    sourceKey,
    slug: String(row.slug),
    expiredAt: Number(row.expires_at),
  });
}

// Fetch the episode page URLs in batches to avoid a slow correlated subquery.
const episodeIds = [...new Set(pending.map((p) => p.episodeId))];
const pageUrls = new Map<string, string>();
for (let index = 0; index < episodeIds.length; index += 200) {
  const batch = episodeIds.slice(index, index + 200);
  const placeholders = batch.map(() => "?").join(",");
  const sourceResult = await client.execute({
    sql: `SELECT episode_id, source_key, page_url FROM episode_sources
          WHERE episode_id IN (${placeholders})
          ORDER BY last_seen_at DESC`,
    args: batch,
  });
  for (const row of sourceResult.rows) {
    const key = `${String(row.episode_id)}:${String(row.source_key)}`;
    if (!pageUrls.has(key)) pageUrls.set(key, String(row.page_url));
  }
}

for (const item of pending) {
  const pageUrl = pageUrls.get(`${item.episodeId}:${item.sourceKey}`);
  if (!pageUrl) continue; // nothing to re-resolve from
  byPair.set(`${item.episodeId}:${item.sourceKey}`, { ...item, pageUrl });
}

const pairs = [...byPair.values()];
const bySource: Record<string, number> = {};
for (const pair of pairs) bySource[pair.sourceKey] = (bySource[pair.sourceKey] ?? 0) + 1;

console.log(
  JSON.stringify(
    {
      mode: apply ? "apply" : "dry-run",
      expiredStreamRows: expiredResult.rows.length,
      distinctEpisodeSourcePairs: pairs.length,
      bySource,
      limit,
    },
    null,
    2,
  ),
);

if (!apply) {
  console.log("Dry run. Tambahkan --apply untuk enqueue job verify.");
  client.close();
  process.exit(0);
}

const dayKey = new Date().toISOString().slice(0, 10);
let created = 0;
let skipped = 0;

for (const pair of pairs.slice(0, limit)) {
  const dedupeKey = `verify:refresh:${pair.episodeId}:${pair.sourceKey}:${dayKey}`;
  const now = Date.now();
  const inserted = await client.execute({
    sql: `INSERT INTO jobs (
            id, source_key, type, status, payload, dedupe_key, attempts,
            next_run_at, created_at, updated_at
          ) VALUES (?,?,?,?,?,?,?,?,?,?)
          ON CONFLICT(dedupe_key) DO NOTHING
          RETURNING id`,
    args: [
      `jb${randomBytes(12).toString("hex")}`,
      pair.sourceKey,
      "verify",
      "QUEUED",
      JSON.stringify({
        animeId: pair.animeId,
        episodeId: pair.episodeId,
        sourceEpisodeUrl: pair.pageUrl,
      }),
      dedupeKey,
      0,
      now,
      now,
      now,
    ],
  });
  if (inserted.rows.length > 0) created += 1;
  else skipped += 1;
}

console.log(JSON.stringify({ enqueued: created, deduped: skipped, dayKey }, null, 2));
client.close();

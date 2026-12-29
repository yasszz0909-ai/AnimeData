import { createAdapter } from "../src/sources";
import { createWorkerStore } from "../src/lib/animehub/worker-store";
import { createAnimeHubTursoClient } from "../src/lib/animehub/turso/client";
import type { SourceStatus } from "../src/lib/animehub/types";

process.env.ANIMEHUB_DATABASE = "turso";
const collectorToken = process.env.COLLECTOR_TOKEN?.trim();
if (!collectorToken) throw new Error("COLLECTOR_TOKEN wajib diset");
const store = createWorkerStore({ mode: "turso", collectorToken });

const sourceFilter = process.argv[2] ?? "";
const limit = Number(process.argv[3] ?? 200);
const concurrency = Math.max(1, Number(process.argv[4] ?? 6));
const NON_ANIME_TYPE = /\b(live[\s-]?action|tokusatsu|dorama)\b/i;

const client = createAnimeHubTursoClient();
const now = Date.now();

const sourceClause = sourceFilter ? " AND source_key = ?" : "";
const args: (string | number)[] = sourceFilter ? [now, sourceFilter, limit] : [now, limit];

const jobs = await client.execute({
  sql: `SELECT id, source_key, payload, attempts FROM jobs
        WHERE type='detail' AND status='QUEUED' AND next_run_at <= ?${sourceClause}
        ORDER BY next_run_at ASC LIMIT ?`,
  args,
});
console.log(`Kandidat job detail: ${jobs.rows.length}`);

const claimed: Array<{ id: string; sourceKey: string; payload: { sourceAnimeKey?: string; fallbackStatus?: string }; attempts: number }> = [];
for (const row of jobs.rows) {
  const jobId = String(row.id);
  const res = await client.execute({
    sql: `UPDATE jobs SET status='RUNNING', attempts = attempts + 1,
          lease_owner = ?, lease_until = ?, updated_at = ?
          WHERE id = ? AND status='QUEUED' RETURNING id`,
    args: ["local-detail", now + 4 * 60 * 60 * 1000, now, jobId],
  });
  if (res.rows.length === 0) continue;
  claimed.push({
    id: jobId,
    sourceKey: String(row.source_key),
    payload: JSON.parse(String(row.payload ?? "{}")),
    attempts: Number(row.attempts ?? 0) + 1,
  });
}
console.log(`Diklaim: ${claimed.length}`);

let done = 0;
let failed = 0;
let episodes = 0;
let cursor = 0;

async function slot() {
  while (cursor < claimed.length) {
    const job = claimed[cursor++];
    const adapter = createAdapter(job.sourceKey);
    if (!adapter || !job.payload.sourceAnimeKey) {
      failed += 1;
      await store.completeJob({ jobId: job.id, status: "FAILED", lastError: "payload/adapter tidak valid" }).catch(() => {});
      continue;
    }
    try {
      const fallbackStatus: SourceStatus =
        job.payload.fallbackStatus === "COMPLETED" || job.payload.fallbackStatus === "UPCOMING"
          ? (job.payload.fallbackStatus as SourceStatus)
          : "ONGOING";
      const detail = await adapter.fetchAnimeDetail(job.payload.sourceAnimeKey, fallbackStatus);
      if (
        (detail.type && NON_ANIME_TYPE.test(detail.type)) ||
        NON_ANIME_TYPE.test(detail.title) ||
        detail.genres.some((g) => NON_ANIME_TYPE.test(g))
      ) {
        await store.completeJob({ jobId: job.id, status: "DONE" });
        done += 1;
        continue;
      }
      await store.applyAnimeDetail({
        sourceKey: job.sourceKey,
        sourceAnimeKey: detail.sourceId,
        sourceUrl: detail.sourceUrl,
        title: detail.title,
        alternativeTitle: detail.alternativeTitle ?? undefined,
        synopsis: detail.synopsis || undefined,
        posterUrl: detail.posterUrl ?? undefined,
        type: detail.type ?? undefined,
        year: detail.year ?? undefined,
        totalEpisodes: detail.totalEpisodes ?? undefined,
        genres: detail.genres,
        sourceStatus: detail.sourceStatus,
        episodes: detail.episodes.map((episode) => ({
          sourceEpisodeKey: `${episode.sourceId}`,
          sourceUrl: episode.sourceUrl,
          title: episode.title,
          number: episode.number,
          kind: episode.kind,
        })),
      });
      await store.completeJob({ jobId: job.id, status: "DONE" });
      done += 1;
      episodes += detail.episodes.length;
      if (done % 10 === 0) console.log(`progres done=${done} failed=${failed} episodes=${episodes}`);
    } catch (error) {
      failed += 1;
      const message = error instanceof Error ? error.message : String(error);
      const status = job.attempts >= 8 ? "FAILED" : "QUEUED";
      await store
        .completeJob({
          jobId: job.id,
          status,
          lastError: message,
          nextRunAt: Date.now() + Math.min(60 * 60 * 1000, 60_000 * 2 ** Math.min(job.attempts, 6)),
        })
        .catch(() => {});
      console.log(`FAIL ${job.sourceKey} ${message.slice(0, 80)}`);
    }
  }
}

await Promise.all(Array.from({ length: concurrency }, () => slot()));
console.log(JSON.stringify({ done, failed, episodes, claimed: claimed.length }));
client.close();

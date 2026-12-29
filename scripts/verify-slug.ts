import { createAdapter } from "../src/sources";
import { createWorkerStore } from "../src/lib/animehub/worker-store";
import { createAnimeHubTursoClient } from "../src/lib/animehub/turso/client";

const slug = process.argv[2];
if (!slug) throw new Error("Pemakaian: npx tsx scripts/verify-slug.ts <slug> [source]");

process.env.ANIMEHUB_DATABASE = "turso";
const collectorToken = process.env.COLLECTOR_TOKEN?.trim();
if (!collectorToken) throw new Error("COLLECTOR_TOKEN wajib diset");
const store = createWorkerStore({ mode: "turso", collectorToken });

const client = createAnimeHubTursoClient();
const animeRow = (await client.execute({
  sql: "SELECT id, title FROM anime WHERE slug = ?",
  args: [slug],
})).rows[0];
if (!animeRow) throw new Error(`Anime tidak ditemukan: ${slug}`);
const animeId = String(animeRow.id);
console.log(`Target ${animeRow.title} (${animeId})`);

const jobs = await client.execute({
  sql: `SELECT id, source_key, attempts, payload FROM jobs
        WHERE type = 'verify' AND status = 'QUEUED' AND payload LIKE ?`,
  args: [`%${animeId}%`],
});
console.log(`Job QUEUED untuk judul ini: ${jobs.rows.length}`);

let done = 0;
let failed = 0;

for (const row of jobs.rows) {
  const payload = JSON.parse(String(row.payload)) as {
    animeId?: string;
    episodeId?: string;
    sourceEpisodeUrl?: string;
  };
  const sourceKey = String(row.source_key);
  const adapter = createAdapter(sourceKey);
  if (!adapter || !payload.episodeId || !payload.sourceEpisodeUrl) {
    failed += 1;
    console.log(`skip ${row.id}: adapter/payload tidak lengkap`);
    continue;
  }

  try {
    const resolution = await adapter.resolveEpisodeStream(payload.sourceEpisodeUrl);
    if (resolution.playbackMode === "embed") {
      await store.saveEmbedStream({
        animeId: payload.animeId!,
        episodeId: payload.episodeId,
        sourceKey,
        quality: resolution.quality,
        server: resolution.server,
        embedUrl: resolution.embedUrl,
      });
    } else {
      const expiresAt = resolution.expiresAt
        ? Date.parse(resolution.expiresAt)
        : Date.now() + 45 * 60 * 1000;
      await store.saveStream({
        animeId: payload.animeId!,
        episodeId: payload.episodeId,
        sourceKey,
        quality: resolution.quality,
        server: resolution.server,
        embedUrl: resolution.embedUrl,
        mediaUrl: resolution.mediaUrl,
        mediaType: resolution.mediaType,
        headers: resolution.headers,
        bytesVerified: resolution.bytesVerified,
        expiresAt,
      });
    }
    await store.completeJob({ jobId: String(row.id), status: "DONE" });
    done += 1;
    console.log(`OK ${sourceKey} episode=${payload.episodeId} mode=${resolution.playbackMode}`);
  } catch (error) {
    failed += 1;
    const message = error instanceof Error ? error.message : String(error);
    console.log(`FAIL ${sourceKey} episode=${payload.episodeId}: ${message}`);
    await store.markVerificationFailure({
      episodeId: payload.episodeId,
      error: message,
      nextVerificationAt: Date.now() + 30 * 60 * 1000,
    }).catch(() => {});
    await store
      .completeJob({ jobId: String(row.id), status: "QUEUED", lastError: message, nextRunAt: Date.now() + 30 * 60 * 1000 })
      .catch(() => {});
  }
}

console.log(JSON.stringify({ done, failed }));
client.close();

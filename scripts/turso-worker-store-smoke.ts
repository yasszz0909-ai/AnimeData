import { rmSync } from "node:fs";

import { createClient } from "@libsql/client";
import { pathToFileURL } from "node:url";

import { catalogGet, getCatalogVersion } from "../src/lib/animehub/turso/read";
import { ensureTursoSchema } from "../src/lib/animehub/turso/schema";
import { createWorkerStore } from "../src/lib/animehub/worker-store";

const path = process.argv[2];
if (!path) {
  throw new Error(
    "Pemakaian: tsx scripts/turso-worker-store-smoke.ts <file-db>",
  );
}

const collectorToken = "local-smoke-token";
rmSync(path, { force: true });
const fileUrl = pathToFileURL(path).href;
const setupClient = createClient({ url: fileUrl });
await ensureTursoSchema(setupClient);
setupClient.close();

process.env.TURSO_DATABASE_URL = fileUrl;
delete process.env.TURSO_AUTH_TOKEN;
delete process.env.ANIMEHUB_TURSO_AUTH_TOKEN;
delete process.env.ANIMEHUB_TURSO_URL;
process.env.COLLECTOR_TOKEN = collectorToken;

const store = createWorkerStore({ mode: "turso", collectorToken });

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`GAGAL: ${message}`);
}

try {
  const dedupeKey = `smoke:store:${Date.now()}`;
  await store.enqueueJob({
    sourceKey: "smoke-source",
    type: "discover",
    dedupeKey,
    payload: { section: "ongoing", page: 1 },
  });

  const claimed = await store.claimJobs({
    workerId: "smoke-store-worker",
    limit: 1,
    leaseMs: 60_000,
    sourceKeys: ["smoke-source"],
  });
  assert(claimed.length === 1, "store.claimJobs mengambil satu job");
  assert(claimed[0]?.type === "discover", "tipe job sesuai");
  assert(
    claimed[0]?.payload.page === 1 && claimed[0]?.payload.section === "ongoing",
    "payload job ter-parse",
  );

  await store.completeJob({
    jobId: claimed[0].id,
    status: "DONE",
  });
  console.log("store enqueue/claim/complete: ok");

  const detail = await store.applyAnimeDetail({
    sourceKey: "smoke-source",
    sourceAnimeKey: "smoke-anime-store",
    sourceUrl: "https://example.invalid/anime/smoke-store",
    title: "Smoke Store Anime",
    posterUrl: "https://example.invalid/poster/smoke-store.jpg",
    type: "TV",
    genres: ["Action"],
    sourceStatus: "ONGOING",
    episodes: [
      {
        sourceEpisodeKey: "episode-1",
        sourceUrl: "https://example.invalid/anime/smoke-store/1",
        title: "Episode 1",
        number: 1,
        kind: "regular",
      },
    ],
  });
  assert(detail.publicationStatus === "HIDDEN", "detail awal HIDDEN");
  assert(detail.createdEpisodes === 1, "satu episode dibuat");
  assert(detail.queuedVerifications === 1, "satu verifikasi diantrikan");
  assert(detail.animeId, "animeId tersedia");

  const client = createClient({ url: fileUrl });
  const episodeResult = await client.execute({
    sql: "SELECT id FROM episodes WHERE anime_id = ?",
    args: [detail.animeId],
  });
  const episodeId = episodeResult.rows[0]?.id;
  assert(typeof episodeId === "string", "episodeId tersedia");
  const slugResult = await client.execute({
    sql: "SELECT slug FROM anime WHERE id = ?",
    args: [detail.animeId],
  });
  const slug = slugResult.rows[0]?.slug;
  assert(typeof slug === "string", "slug anime tersedia");

  const saved = await store.saveEmbedStream({
    animeId: detail.animeId,
    episodeId,
    sourceKey: "smoke-source",
    quality: "720p",
    server: "smoke",
    embedUrl: "https://example.invalid/embed/smoke",
  });
  assert(saved.playbackMode === "embed", "mode embed tersimpan");
  assert(saved.publicationStatus === "PLAYABLE", "anime menjadi PLAYABLE");

  const catalog = await catalogGet(client, { slug });
  assert(catalog !== null, "anime tampil di katalog publik");
  assert(catalog.episodes.length === 1, "episode publik terverifikasi");
  assert(catalog.episodes[0]?.streams.length === 1, "stream publik tersedia");
  assert(
    catalog.episodes[0]?.streams.every((stream) => stream.playbackMode === "embed"),
    "stream publik bermode embed",
  );
  assert((await getCatalogVersion(client)) >= 2, "catalog_version naik");
  client.close();
  console.log("store apply detail/save embed: ok");
  console.log("SEMUA SMOKE TEST WORKER STORE LULUS");
} finally {
  // createClient above is closed before the process exits.
}

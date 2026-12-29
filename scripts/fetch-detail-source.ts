import { createAdapter } from "../src/sources";
import { createWorkerStore } from "../src/lib/animehub/worker-store";

process.env.ANIMEHUB_DATABASE = "turso";
const collectorToken = process.env.COLLECTOR_TOKEN?.trim();
if (!collectorToken) throw new Error("COLLECTOR_TOKEN wajib diset");
const store = createWorkerStore({ mode: "turso", collectorToken });

const sourceKey = process.argv[2];
const sourceAnimeKey = process.argv[3];
if (!sourceKey || !sourceAnimeKey) {
  throw new Error("Pemakaian: npx tsx scripts/fetch-detail-source.ts <sourceKey> <sourceAnimeKey>");
}

const adapter = createAdapter(sourceKey);
if (!adapter) throw new Error(`Sumber tidak didukung: ${sourceKey}`);

const detail = await adapter.fetchAnimeDetail(sourceAnimeKey, "ONGOING");
console.log(`detail: ${detail.title} episodes=${detail.episodes.length} poster=${detail.posterUrl ? "ada" : "kosong"} synopsis=${detail.synopsis ? "ada" : "kosong"}`);

const result = await store.applyAnimeDetail({
  sourceKey,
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
console.log("applyAnimeDetail:", JSON.stringify(result));

import { ConvexHttpClient } from "convex/browser";
import { anyApi } from "convex/server";

import { createAdapter } from "../src/sources";

/**
 * Directly re-ingest one title with fresh episode identifiers. This bypasses
 * detail-job queues, which can otherwise be consumed by runners on older code.
 * New episodeSources get verification jobs immediately.
 */
const token = process.env.COLLECTOR_TOKEN;
if (!token) throw new Error("COLLECTOR_TOKEN wajib diisi");
const sourceKey = process.env.REPAIR_SOURCE ?? "oploverz";
const slugs = (process.env.REPAIR_SLUGS ?? "").split(",").map((v) => v.trim()).filter(Boolean);
const prefix = process.env.REPAIR_EPISODE_PREFIX ?? "r3:";
const titleOverride = process.env.REPAIR_TITLE_OVERRIDE?.trim() || undefined;
if (slugs.length === 0) throw new Error("REPAIR_SLUGS wajib diisi");
const client = new ConvexHttpClient(
  process.env.CONVEX_URL ?? "https://dusty-cobra-153.convex.cloud"
);
const api = anyApi;
const adapter = createAdapter(sourceKey);
if (!adapter) throw new Error(`Sumber tidak didukung: ${sourceKey}`);

for (const slug of slugs) {
  const detail = await adapter.fetchAnimeDetail(slug, "COMPLETED");
  const result = await client.mutation(api.ingest.applyAnimeDetail, {
    token,
    sourceKey,
    sourceAnimeKey: detail.sourceId,
    sourceUrl: detail.sourceUrl,
    title: titleOverride ?? detail.title,
    alternativeTitle: detail.alternativeTitle ?? undefined,
    synopsis: detail.synopsis || undefined,
    posterUrl: detail.posterUrl ?? undefined,
    type: detail.type ?? undefined,
    year: detail.year ?? undefined,
    totalEpisodes: detail.totalEpisodes ?? undefined,
    genres: detail.genres,
    sourceStatus: detail.sourceStatus,
    episodes: detail.episodes.map((episode) => ({
      sourceEpisodeKey: `${prefix}${episode.sourceId}`,
      sourceUrl: episode.sourceUrl,
      title: episode.title,
      number: episode.number,
      kind: episode.kind,
    })),
  });
  console.log(JSON.stringify({ sourceKey, slug, episodes: detail.episodes.length, result }));
}

import { ConvexHttpClient } from "convex/browser";
import { anyApi } from "convex/server";

import { createAdapter } from "../src/sources";

/**
 * Re-ingest incomplete public titles directly from the source that supplied
 * their poster. Direct ingestion avoids queued detail jobs, which can starve
 * behind verification work. The fresh episode prefix makes new source rows so
 * only the missing episodes are scheduled for verification.
 */
const token = process.env.COLLECTOR_TOKEN;
if (!token) throw new Error("COLLECTOR_TOKEN wajib diisi");
const prefix = process.env.REPAIR_EPISODE_PREFIX ?? "fix1:";
const limit = Number(process.env.REPAIR_LIMIT ?? "25");
const dryRun = process.env.REPAIR_DRY_RUN === "1";
const client = new ConvexHttpClient(
  process.env.CONVEX_URL ?? "https://dusty-cobra-153.convex.cloud"
);
const api = anyApi;

const sourceByHost: Record<string, string> = {
  "backapi.oploverz.ac": "oploverz",
  "otakudesu.host": "otakudesu",
  "samehadaku.li": "samehadaku",
  "v21.kuramanime.bet": "kuramanime",
  "kuramanime.bet": "kuramanime",
  "kuronime": "kuronime",
};

async function getTitles() {
  const titles: any[] = [];
  let cursor: string | null = null;
  do {
    const page: any = await client.query(api.catalog.list, {
      publicationStatus: "PLAYABLE",
      paginationOpts: { numItems: 100, cursor },
    });
    titles.push(...page.page);
    cursor = page.isDone ? null : page.continueCursor;
  } while (cursor);
  return titles;
}

const all = await getTitles();
const incomplete: Array<{ item: any; total: number; ready: number }> = [];
for (let i = 0; i < all.length; i += 12) {
  const chunk = all.slice(i, i + 12);
  await Promise.all(
    chunk.map(async (item) => {
      try {
        const detail: any = await client.query(api.catalog.get, { slug: item.slug });
        const ready = (detail.episodes ?? []).length;
        const total = item.totalEpisodes ?? 0;
        if (total > 0 && ready < total) incomplete.push({ item, total, ready });
      } catch {
        // Leave unreadable titles out of this repair pass.
      }
    })
  );
}
incomplete.sort((a, b) => a.ready / a.total - b.ready / b.total);

console.log(
  JSON.stringify({
    candidates: incomplete.length,
    processing: Math.min(limit, incomplete.length),
    prefix,
    dryRun,
  })
);

for (const { item, total, ready } of incomplete.slice(0, limit)) {
  let host = "";
  try {
    host = new URL(item.posterUrl).hostname;
  } catch {
    // Unknown hostname.
  }
  const sourceKey = Object.entries(sourceByHost).find(([key]) => host.includes(key))?.[1];
  if (!sourceKey) {
    console.log(JSON.stringify({ slug: item.slug, skipped: "sumber tidak dikenali", host }));
    continue;
  }
  const adapter = createAdapter(sourceKey);
  if (!adapter) {
    console.log(JSON.stringify({ slug: item.slug, skipped: "adapter tidak tersedia", sourceKey }));
    continue;
  }
  try {
    const detail = await adapter.fetchAnimeDetail(item.slug, item.sourceStatus ?? "ONGOING");
    if (dryRun) {
      console.log(JSON.stringify({ slug: item.slug, sourceKey, ready, total, episodes: detail.episodes.length }));
      continue;
    }
    const result = await client.mutation(api.ingest.applyAnimeDetail, {
      token,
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
        sourceEpisodeKey: `${prefix}${episode.sourceId}`,
        sourceUrl: episode.sourceUrl,
        title: episode.title,
        number: episode.number,
        kind: episode.kind,
      })),
    });
    console.log(
      JSON.stringify({
        slug: item.slug,
        sourceKey,
        ready,
        total,
        sourceEpisodes: detail.episodes.length,
        createdEpisodeSources: (result as any).createdEpisodeSources,
        queuedVerifications: (result as any).queuedVerifications,
      })
    );
  } catch (error) {
    console.log(
      JSON.stringify({
        slug: item.slug,
        sourceKey,
        failed: error instanceof Error ? error.message : String(error),
      })
    );
  }
}

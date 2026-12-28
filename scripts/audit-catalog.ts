import { ConvexHttpClient } from "convex/browser";
import { anyApi } from "convex/server";

const client = new ConvexHttpClient(
  process.env.CONVEX_URL ?? "https://dusty-cobra-153.convex.cloud"
);

const titles: Array<{ slug: string; title: string; totalEpisodes?: number | null }> = [];
let cursor: string | null = null;
do {
  const page: any = await client.query(anyApi.catalog.list, {
    publicationStatus: "PLAYABLE",
    paginationOpts: { numItems: 100, cursor },
  });
  for (const item of page.page) {
    titles.push({
      slug: item.slug,
      title: item.title,
      totalEpisodes: item.totalEpisodes,
    });
  }
  cursor = page.isDone ? null : page.continueCursor;
} while (cursor);

const incomplete: Array<{
  slug: string;
  title: string;
  total: number;
  ready: number;
}> = [];
const missingTotals: Array<{ slug: string; title: string }> = [];

for (let i = 0; i < titles.length; i += 12) {
  const chunk = titles.slice(i, i + 12);
  const results = await Promise.all(
    chunk.map(async (item) => {
      try {
        const detail: any = await client.query(anyApi.catalog.get, { slug: item.slug });
        return { item, detail };
      } catch {
        return { item, detail: null };
      }
    })
  );
  for (const { item, detail } of results) {
    if (!detail) continue;
    const ready = (detail.episodes ?? []).length;
    const total = item.totalEpisodes ?? 0;
    if (!total) {
      missingTotals.push({ slug: item.slug, title: item.title });
    } else if (ready < total) {
      incomplete.push({ slug: item.slug, title: item.title, total, ready });
    }
  }
}

console.log(
  JSON.stringify(
    {
      playableTitles: titles.length,
      completeTitles: titles.length - incomplete.length - missingTotals.length,
      incompleteTitles: incomplete.length,
      titlesWithoutTotal: missingTotals.length,
      topIncomplete: incomplete
        .sort((a, b) => a.ready / a.total - b.ready / b.total)
        .slice(0, 40),
      at: new Date().toISOString(),
    },
    null,
    2
  )
);

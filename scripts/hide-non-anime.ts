import { ConvexHttpClient } from "convex/browser";
import { anyApi } from "convex/server";

const NON_ANIME_TITLE = /\b(live[\s-]?action|tokusatsu|dorama)\b/i;

const url = process.env.CONVEX_URL ?? "https://expert-aardvark-101.convex.cloud";
const token = process.env.COLLECTOR_TOKEN?.trim();
if (!token) {
  throw new Error("COLLECTOR_TOKEN belum diset");
}

const client = new ConvexHttpClient(url);
const statuses = ["PLAYABLE", "COMING_SOON"] as const;
let hidden = 0;

for (const status of statuses) {
  let cursor: string | null = null;

  for (let page = 0; page < 1000; page += 1) {
    const result = (await client.query(anyApi.catalog.list, {
      publicationStatus: status,
      paginationOpts: { numItems: 100, cursor },
    })) as { page: any[]; isDone: boolean; continueCursor: string };

    for (const anime of result.page) {
      if (
        !NON_ANIME_TITLE.test(anime.title) &&
        !(anime.genres ?? []).some((genre: string) => NON_ANIME_TITLE.test(genre))
      ) {
        continue;
      }

      // The current Convex deployment has no dedicated delete/hide mutation.
      // Re-applying the title with an empty type makes the existing publication
      // rule hide it without touching its verified episodes or streams.
      await client.mutation(anyApi.ingest.applyAnimeDetail, {
        token,
        sourceKey: "admin-cleanup",
        sourceAnimeKey: `non-anime:${anime.slug}`,
        sourceUrl: "https://anime-data.local/admin-cleanup",
        title: anime.title,
        alternativeTitle: anime.titleAlt ?? undefined,
        synopsis: anime.synopsis ?? undefined,
        posterUrl: anime.posterUrl ?? undefined,
        type: "",
        year: anime.year ?? undefined,
        totalEpisodes: anime.totalEpisodes ?? undefined,
        genres: anime.genres ?? [],
        sourceStatus: anime.sourceStatus,
        episodes: [],
      });

      hidden += 1;
      console.log(`Disembunyikan: ${anime.title}`);
    }

    if (result.isDone) break;
    cursor = result.continueCursor;
  }
}

console.log(`Selesai. ${hidden} judul non-anime disembunyikan.`);

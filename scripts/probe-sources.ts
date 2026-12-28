import { createAdapter } from "../src/sources/index";

const key = process.argv[2];
const mode = process.argv[3] ?? "all";
if (!key) throw new Error("Usage: tsx scripts/probe-sources.ts <source> [discover|detail|stream|all]");
const adapter = createAdapter(key);
if (!adapter) throw new Error(`Unknown source ${key}`);

const page = await adapter.discoverPage("ongoing", 1);
console.log(
  JSON.stringify(
    {
      source: key,
      discovery: page.items.slice(0, 3).map((item) => ({
        sourceId: item.sourceId,
        title: item.title,
        status: item.sourceStatus,
        poster: Boolean(item.posterUrl),
      })),
      hasNextPage: page.hasNextPage,
    },
    null,
    2
  )
);

if (mode === "discover") process.exit(0);
const slugArg = process.argv[4];
const target = slugArg
  ? { sourceId: slugArg, sourceStatus: "ONGOING" as const }
  : page.items[0];
if (!target) throw new Error("No discovery item");
const detail = await adapter.fetchAnimeDetail(target.sourceId, target.sourceStatus);
console.log(
  JSON.stringify(
    {
      detail: {
        title: detail.title,
        type: detail.type,
        year: detail.year,
        status: detail.sourceStatus,
        totalEpisodes: detail.totalEpisodes,
        genres: detail.genres,
        episodeCount: detail.episodes.length,
        firstEpisode: detail.episodes[0]?.number,
        lastEpisode: detail.episodes[detail.episodes.length - 1]?.number,
        synopsisLength: detail.synopsis.length,
      },
    },
    null,
    2
  )
);

if (mode === "detail") process.exit(0);
const episode = detail.episodes[0];
if (!episode) throw new Error("No episode in detail");
const stream = await adapter.resolveEpisodeStream(episode.sourceUrl, (stage) => console.error(`[${key}] ${stage}`));
console.log(
  JSON.stringify(
    {
      stream: {
        mediaType: stream.mediaType,
        quality: stream.quality,
        server: stream.server,
        bytesVerified: stream.bytesVerified,
        expiresAt: stream.expiresAt,
      },
    },
    null,
    2
  )
);

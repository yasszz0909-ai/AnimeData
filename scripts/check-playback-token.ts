import { ConvexHttpClient } from "convex/browser";
import { anyApi } from "convex/server";

const convexUrl = process.env.CONVEX_URL;
const collectorToken = process.env.COLLECTOR_TOKEN;

if (!convexUrl || !collectorToken) {
  throw new Error("CONVEX_URL and COLLECTOR_TOKEN are required");
}

const client = new ConvexHttpClient(convexUrl);
const catalog = await client.query(anyApi.catalog.list, {
  publicationStatus: "PLAYABLE",
  paginationOpts: { numItems: 1, cursor: null },
});

const anime = catalog.page[0];
if (!anime) {
  throw new Error("No playable catalog title found");
}

const detail = await client.query(anyApi.catalog.get, { slug: anime.slug });
const stream = detail?.episodes
  ?.flatMap((episode: { streams?: Array<{ id: string }> }) => episode.streams ?? [])
  ?.find(Boolean);

if (!stream) {
  throw new Error("No catalog stream found");
}

try {
  await client.query(anyApi.playback.getStream, {
    token: collectorToken,
    streamId: stream.id,
  });
  console.log("PLAYBACK_TOKEN_MATCH=yes");
} catch (error) {
  console.log("PLAYBACK_TOKEN_MATCH=no");
  const message = error instanceof Error ? error.message : String(error);
  if (!message.includes("Unauthorized")) {
    console.log(`PLAYBACK_QUERY_ERROR=${message.slice(0, 200)}`);
  }
}

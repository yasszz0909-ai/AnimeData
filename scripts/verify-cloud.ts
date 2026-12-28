import { ConvexHttpClient } from "convex/browser";
import { anyApi } from "convex/server";

const url = process.env.CONVEX_URL;
const playbackToken = process.env.YASHUB_PLAYBACK_TOKEN;

if (!url || !playbackToken) {
  throw new Error("CONVEX_URL dan YASHUB_PLAYBACK_TOKEN wajib diisi");
}

const client = new ConvexHttpClient(url);
const listed = await client.query(anyApi.catalog.list, {
  paginationOpts: { numItems: 5, cursor: null },
});

const first = listed.page[0];
if (!first) {
  throw new Error("Belum ada anime PLAYABLE di katalog");
}

const details = (await client.query(anyApi.catalog.get, {
  slug: first.slug,
})) as {
  episodes: Array<{ number: number; streams?: Array<{ id: string }> }>;
};

let firstPlayableEpisode: { number: number } | null = null;
let firstStream: { id: string } | null = null;
for (const episode of details.episodes) {
  const stream = episode.streams?.[0];
  if (stream) {
    firstPlayableEpisode = episode;
    firstStream = stream;
    break;
  }
}

if (!firstPlayableEpisode || !firstStream) {
  throw new Error("Katalog belum memiliki stream terverifikasi");
}

const stream = await client.query(anyApi.playback.getStream, {
  token: playbackToken,
  streamId: firstStream.id,
});

if (!stream.mediaUrl) {
  throw new Error("Stream tidak dapat di-resolve");
}

const mediaResponse = await fetch(stream.mediaUrl, {
  headers: {
    ...stream.headers,
    Range: "bytes=0-63",
  },
});

const bytes = new Uint8Array(await mediaResponse.arrayBuffer());

console.log(
  JSON.stringify(
    {
      catalogCount: listed.page.length,
      slug: first.slug,
      episode: firstPlayableEpisode.number,
      streamResolved: true,
      mediaType: stream.mediaType,
      quality: stream.quality,
      rangeStatus: mediaResponse.status,
      bytesRead: bytes.length,
    },
    null,
    2
  )
);

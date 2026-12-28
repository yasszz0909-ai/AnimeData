import { OtakudesuAdapter } from "../src/lib/animehub/sources/otakudesu";

const adapter = new OtakudesuAdapter();
const page = await adapter.discoverPage("ongoing", 1);
const first = page.items[0];
if (!first) throw new Error("Tidak ada anime");

const detail = await adapter.fetchAnimeDetail(first.sourceId, first.sourceStatus);
console.log(
  JSON.stringify(
    {
      title: detail.title,
      episodes: detail.episodes.length,
      firstEpisode: detail.episodes[0] ?? null,
    },
    null,
    2
  )
);

const episode = detail.episodes.find((item) => item.number > 0);
if (!episode) throw new Error("Tidak ada episode");
const resolution = await adapter.resolveEpisodeStream(episode.sourceUrl, (stage) => {
  console.log(`stage: ${stage}`);
});

console.log(
  JSON.stringify(
    {
      mediaType: resolution.mediaType,
      quality: resolution.quality,
      server: resolution.server,
      bytesVerified: resolution.bytesVerified,
    },
    null,
    2
  )
);

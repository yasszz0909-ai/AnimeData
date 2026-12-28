import { createAdapter } from "../src/sources/index";
import type { SourceStatus } from "../src/lib/animehub/types";

const [source, slug, status = "COMPLETED"] = process.argv.slice(2);
if (!source || !slug) {
  throw new Error("Usage: tsx scripts/check-source-episodes.ts <source> <slug> [status]");
}
const adapter = createAdapter(source);
if (!adapter) throw new Error(`Source not supported: ${source}`);

const detail = await adapter.fetchAnimeDetail(slug, status as SourceStatus);
console.log(
  `title=${detail.title} type=${detail.type} status=${detail.sourceStatus} total=${detail.totalEpisodes} episodes=${detail.episodes.length}`
);

let ok = 0;
let failed = 0;
for (const episode of detail.episodes) {
  try {
    const stream = await adapter.resolveEpisodeStream(episode.sourceUrl, (stage) =>
      console.log(`[${episode.number ?? "?"}] ${stage}`)
    );
    ok += 1;
    console.log(`OK ${episode.number} ${stream.server} ${stream.quality} bytes=${stream.bytesVerified}`);
  } catch (error) {
    failed += 1;
    console.log(
      `FAIL ${episode.number} ${error instanceof Error ? error.message : String(error)}`
    );
  }
}
console.log(`done ok=${ok} failed=${failed}`);

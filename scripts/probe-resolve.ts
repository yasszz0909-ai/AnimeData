import { createAdapter } from "../src/sources";

const sourceKey = process.argv[2];
const episodeUrl = process.argv[3];
if (!sourceKey || !episodeUrl) {
  console.error("pemakaian: npx tsx scripts/probe-resolve.ts <source> <episodeUrl>");
  process.exit(1);
}
const adapter = createAdapter(sourceKey);
if (!adapter) { console.error("sumber tidak dikenal"); process.exit(1); }
try {
  const res = await adapter.resolveEpisodeStream(episodeUrl, (stage) => console.log("stage:", stage));
  console.log("OK", JSON.stringify({ playbackMode: res.playbackMode, server: res.server, quality: res.quality, mediaType: res.mediaType }));
} catch (e) {
  console.log("ERR", e instanceof Error ? e.message : e);
}

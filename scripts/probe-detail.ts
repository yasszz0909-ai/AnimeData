import { createAdapter } from "../src/sources";

const sourceKey = process.argv[2];
const sourceAnimeKey = process.argv[3];
if (!sourceKey || !sourceAnimeKey) {
  console.error("pemakaian: npx tsx scripts/probe-detail.ts <source> <sourceAnimeKey>");
  process.exit(1);
}
const adapter = createAdapter(sourceKey);
if (!adapter) { console.error("sumber tidak dikenal"); process.exit(1); }
try {
  const d = await adapter.fetchAnimeDetail(sourceAnimeKey, "ONGOING");
  console.log(JSON.stringify({
    title: d.title, status: d.sourceStatus, type: d.type, year: d.year,
    totalEpisodes: d.totalEpisodes, episodes: d.episodes.length,
    first: d.episodes.slice(0, 3).map((e) => ({ n: e.number, u: e.sourceUrl })),
    last: d.episodes.slice(-3).map((e) => ({ n: e.number, u: e.sourceUrl })),
  }, null, 2));
} catch (e) {
  console.log("ERR", e instanceof Error ? e.message : e);
}

import { readFileSync } from "node:fs";
import { join } from "node:path";

const dir = process.env.CONVEX_EXPORT_DIR ?? process.argv[2];
if (!dir) throw new Error("CONVEX_EXPORT_DIR or directory argument required");

type Row = Record<string, unknown>;

function rows(table: string): Row[] {
  const path = join(dir!, table, "documents.jsonl");
  return readFileSync(path, "utf8")
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Row);
}

function count(value: unknown): Map<string, number> {
  const result = new Map<string, number>();
  for (const entry of value as unknown[]) {
    const key = String(entry);
    result.set(key, (result.get(key) ?? 0) + 1);
  }
  return result;
}

function printDistribution(label: string, values: unknown[]) {
  console.log(`\n${label}`);
  for (const [key, n] of [...count(values)].sort((a, b) => b[1] - a[1])) {
    console.log(`  ${key}: ${n}`);
  }
}

function duplicates(label: string, values: string[]) {
  const seen = new Map<string, number>();
  for (const value of values) seen.set(value, (seen.get(value) ?? 0) + 1);
  const dup = [...seen].filter(([, n]) => n > 1);
  console.log(`${label}: ${dup.length} duplicate keys, ${dup.reduce((sum, [, n]) => sum + n, 0)} rows`);
  for (const [key, n] of dup.slice(0, 5)) console.log(`  ${key}: ${n}`);
}

const anime = rows("anime");
const animeSources = rows("animeSources");
const episodes = rows("episodes");
const episodeSources = rows("episodeSources");
const streams = rows("streams");
const jobs = rows("jobs");

console.log("row counts", {
  anime: anime.length,
  animeSources: animeSources.length,
  episodes: episodes.length,
  episodeSources: episodeSources.length,
  streams: streams.length,
  jobs: jobs.length,
});

const animeIds = new Set(anime.map((row) => String(row._id)));
const episodeIds = new Set(episodes.map((row) => String(row._id)));

duplicates("anime canonicalKey", anime.map((row) => String(row.canonicalKey)));
duplicates("anime slug", anime.map((row) => String(row.slug)));
duplicates(
  "animeSources sourceKey/sourceAnimeKey",
  animeSources.map((row) => `${String(row.sourceKey)}\u0000${String(row.sourceAnimeKey)}`),
);
duplicates(
  "episodes animeId/episodeKey",
  episodes.map((row) => `${String(row.animeId)}\u0000${String(row.episodeKey)}`),
);
duplicates(
  "episodeSources sourceKey/sourceEpisodeKey",
  episodeSources.map((row) => `${String(row.sourceKey)}\u0000${String(row.sourceEpisodeKey)}`),
);
duplicates("jobs dedupeKey", jobs.map((row) => String(row.dedupeKey)));
duplicates(
  "streams episodeId/sourceKey/server/quality",
  streams.map((row) =>
    [row.episodeId, row.sourceKey, row.server, row.quality].map(String).join("\u0000"),
  ),
);

const orphans = {
  animeSourcesAnime: animeSources.filter((row) => !animeIds.has(String(row.animeId))).length,
  episodesAnime: episodes.filter((row) => !animeIds.has(String(row.animeId))).length,
  episodeSourcesEpisode: episodeSources.filter((row) => !episodeIds.has(String(row.episodeId))).length,
  episodeSourcesAnime: episodeSources.filter((row) => !animeIds.has(String(row.animeId))).length,
  streamsEpisode: streams.filter((row) => !episodeIds.has(String(row.episodeId))).length,
  streamsAnime: streams.filter((row) => !animeIds.has(String(row.animeId))).length,
};
console.log("\norphans", orphans);

printDistribution("anime publicationStatus", anime.map((row) => row.publicationStatus));
printDistribution("anime sourceStatus", anime.map((row) => row.sourceStatus));
printDistribution("episode status", episodes.map((row) => row.status));
printDistribution("stream sourceKey", streams.map((row) => row.sourceKey));
printDistribution("streams stale", streams.map((row) => (row.staleAt == null ? "active" : "stale")));
printDistribution("job status", jobs.map((row) => row.status));
printDistribution("job sourceKey", jobs.map((row) => row.sourceKey));
printDistribution("job type", jobs.map((row) => row.type));

const jobPayloadKeys = new Set<string>();
for (const job of jobs) {
  const payload = job.payload;
  if (payload && typeof payload === "object") {
    for (const key of Object.keys(payload as Record<string, unknown>)) {
      jobPayloadKeys.add(`${String(job.type)}:${key}`);
    }
  }
}
console.log("\njob payload keys", [...jobPayloadKeys].sort());

const animeWithoutPoster = anime.filter((row) => !String(row.posterUrl ?? "").trim()).length;
const animeWithoutType = anime.filter((row) => !String(row.type ?? "").trim()).length;
const animeWithoutTotal = anime.filter((row) => row.totalEpisodes == null).length;
console.log("\nanime optional gaps", { animeWithoutPoster, animeWithoutType, animeWithoutTotal });

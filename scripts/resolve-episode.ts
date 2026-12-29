import { createAdapter } from "../src/sources";

const sourceKey = process.argv[2];
const episodeUrl = process.argv[3];
if (!sourceKey || !episodeUrl) {
  throw new Error("Pemakaian: npx tsx scripts/resolve-episode.ts <sourceKey> <episodeUrl>");
}
const adapter = createAdapter(sourceKey);
if (!adapter) throw new Error(`Sumber tidak didukung: ${sourceKey}`);
try {
  const resolution = await adapter.resolveEpisodeStream(episodeUrl, (stage) => console.log("  ·", stage));
  console.log(
    JSON.stringify(
      {
        playbackMode: resolution.playbackMode ?? "direct",
        server: resolution.server,
        embedUrl: resolution.embedUrl,
        mediaUrl: resolution.mediaUrl?.slice(0, 120),
        mediaType: resolution.mediaType,
        quality: resolution.quality,
        bytesVerified: resolution.bytesVerified,
      },
      null,
      2
    )
  );
} catch (error) {
  console.log("GAGAL:", error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}

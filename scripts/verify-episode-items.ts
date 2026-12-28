import { ConvexHttpClient } from "convex/browser";
import { anyApi } from "convex/server";
import { createAdapter } from "../src/sources";

interface Item {
  animeId: string;
  episodeId: string;
  sourceKey: string;
  sourceEpisodeUrl: string;
  jobId: string;
}

const token = process.env.COLLECTOR_TOKEN;
if (!token) throw new Error("COLLECTOR_TOKEN wajib");
const items = JSON.parse(process.env.VERIFY_ITEMS ?? "[]") as Item[];
const client = new ConvexHttpClient(process.env.CONVEX_URL ?? "https://dusty-cobra-153.convex.cloud");

for (const item of items) {
  const adapter = createAdapter(item.sourceKey);
  if (!adapter) throw new Error(`Sumber tidak didukung: ${item.sourceKey}`);
  try {
    const resolution = await adapter.resolveEpisodeStream(item.sourceEpisodeUrl, (stage) =>
      console.log(`[${item.episodeId}] ${stage}`)
    );
    if (resolution.playbackMode === "embed") {
      await client.mutation(anyApi.ingest.saveEmbedStream, {
        token,
        animeId: item.animeId,
        episodeId: item.episodeId,
        sourceKey: item.sourceKey,
        quality: resolution.quality,
        server: resolution.server,
        embedUrl: resolution.embedUrl,
      });
    } else {
      await client.mutation(anyApi.ingest.saveStream, {
        token,
        animeId: item.animeId,
        episodeId: item.episodeId,
        sourceKey: item.sourceKey,
        quality: resolution.quality,
        server: resolution.server,
        embedUrl: resolution.embedUrl,
        mediaUrl: resolution.mediaUrl,
        mediaType: resolution.mediaType,
        headers: resolution.headers,
        bytesVerified: resolution.bytesVerified,
        expiresAt: resolution.expiresAt ? Date.parse(resolution.expiresAt) : Date.now() + 45 * 60 * 1000,
      });
    }
    await client.mutation(anyApi.collector.completeJob, {
      token,
      jobId: item.jobId,
      status: "DONE",
    });
    console.log(`OK ${item.episodeId} ${resolution.playbackMode ?? "direct"}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await client.mutation(anyApi.collector.completeJob, {
      token,
      jobId: item.jobId,
      status: "QUEUED",
      nextRunAt: Date.now() + 15 * 60 * 1000,
      lastError: message.slice(0, 400),
    });
    await client.mutation(anyApi.ingest.markVerificationFailure, {
      token,
      episodeId: item.episodeId,
      error: message.slice(0, 400),
      nextVerificationAt: Date.now() + 15 * 60 * 1000,
    });
    console.error(`FAIL ${item.episodeId}: ${message}`);
  }
}

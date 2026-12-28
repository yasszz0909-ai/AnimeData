import { v } from "convex/values";

import { query } from "./_generated/server";
import { assertPlaybackToken } from "./lib/auth";

/**
 * Server-to-server playback lookup for YasHub. It intentionally returns the
 * media URL and required request headers only to a caller holding the
 * playback token; the browser never receives this response directly.
 */
export const getStream = query({
  args: {
    token: v.string(),
    streamId: v.id("streams"),
  },
  handler: async (ctx, args) => {
    assertPlaybackToken(args.token);

    const stream = await ctx.db.get(args.streamId);
    if (!stream || stream.staleAt !== undefined) return null;

    const anime = await ctx.db.get(stream.animeId);
    if (!anime || anime.contentPolicy === "blocked") return null;
    // Streams with a player embed can be re-resolved by YasHub at playback
    // time, so only the ephemeral direct URLs need to obey expiresAt.
    if (!stream.embedUrl && stream.expiresAt <= Date.now()) return null;

    return {
      streamId: stream._id,
      episodeId: stream.episodeId,
      animeId: stream.animeId,
      mediaUrl: stream.mediaUrl,
      embedUrl: stream.embedUrl,
      playbackMode: stream.playbackMode ?? "direct",
      mediaType: stream.mediaType,
      headers: stream.headers,
      quality: stream.quality,
      server: stream.server,
      verifiedAt: stream.verifiedAt,
      expiresAt: stream.expiresAt,
    };
  },
});

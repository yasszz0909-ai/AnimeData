import { paginationOptsValidator } from "convex/server";
import { v } from "convex/values";

import type { Doc } from "./_generated/dataModel";
import { query } from "./_generated/server";
import { publicationStatusValidator } from "./lib/validators";

function publicAnime(anime: Doc<"anime">) {
  return {
    id: anime._id,
    slug: anime.slug,
    title: anime.title,
    titleAlt: anime.titleAlt,
    synopsis: anime.synopsis,
    posterUrl: anime.posterUrl,
    year: anime.year,
    type: anime.type,
    genres: anime.genres,
    totalEpisodes: anime.totalEpisodes,
    regularEpisodeCount: anime.regularEpisodeCount ?? null,
    verifiedEpisodeCount: anime.verifiedEpisodeCount ?? null,
    publicationStatus: anime.publicationStatus,
    sourceStatus: anime.sourceStatus,
    firstAiredAt: anime.firstAiredAt,
    lastEpisodeAt: anime.lastEpisodeAt,
    updatedAt: anime.updatedAt,
  };
}

export const list = query({
  args: {
    publicationStatus: v.optional(publicationStatusValidator),
    paginationOpts: paginationOptsValidator,
  },
  handler: async (ctx, args) => {
    const status = args.publicationStatus ?? "PLAYABLE";
    if (status === "HIDDEN") {
      throw new Error("Status katalog tidak valid");
    }

    const page = await ctx.db
      .query("anime")
      .withIndex("by_publicationStatus_updatedAt", (q) =>
        q.eq("publicationStatus", status)
      )
      .order("desc")
      .paginate(args.paginationOpts);

    return {
      ...page,
      page: page.page.map(publicAnime),
    };
  },
});

export const search = query({
  args: {
    text: v.string(),
    publicationStatus: v.optional(publicationStatusValidator),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const status = args.publicationStatus ?? "PLAYABLE";
    if (status === "HIDDEN") {
      return [];
    }

    const limit = Math.min(Math.max(args.limit ?? 20, 1), 50);
    const results = await ctx.db
      .query("anime")
      .withSearchIndex("search_title", (q) =>
        q.search("title", args.text).eq("publicationStatus", status)
      )
      .take(limit);

    return results.map(publicAnime);
  },
});

export const get = query({
  args: {
    slug: v.string(),
  },
  handler: async (ctx, args) => {
    const anime = await ctx.db
      .query("anime")
      .withIndex("by_slug", (q) => q.eq("slug", args.slug))
      .unique();

    if (!anime || anime.publicationStatus === "HIDDEN") {
      return null;
    }

    const episodeRows = await ctx.db
      .query("episodes")
      .withIndex("by_animeId_episodeKey", (q) => q.eq("animeId", anime._id))
      .collect();

    const episodes = await Promise.all(
      episodeRows
        .filter((episode) => episode.status === "VERIFIED")
        .sort((a, b) => {
          if (a.number === undefined && b.number === undefined) {
            return a.episodeKey.localeCompare(b.episodeKey);
          }
          if (a.number === undefined) return 1;
          if (b.number === undefined) return -1;
          return a.number - b.number;
        })
        .map(async (episode) => {
          const streams = await ctx.db
            .query("streams")
            .withIndex("by_episodeId_verifiedAt", (q) =>
              q.eq("episodeId", episode._id)
            )
            .order("desc")
            .take(10);

          return {
            id: episode._id,
            number: episode.number,
            episodeKey: episode.episodeKey,
            title: episode.title,
            isSpecial: episode.isSpecial,
            verifiedAt: episode.verifiedAt,
            // Only the opaque stream id and quality reach the browser.
            streams: streams
              .filter((stream) => stream.staleAt === undefined)
              .map((stream) => ({
                id: stream._id,
                quality: stream.quality,
                playbackMode: stream.playbackMode ?? "direct",
                embedUrl:
                  stream.playbackMode === "embed" ? stream.embedUrl : undefined,
              })),
          };
        })
    );

    return {
      anime: publicAnime(anime),
      episodes,
    };
  },
});

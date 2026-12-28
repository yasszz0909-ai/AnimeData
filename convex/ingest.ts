import { v } from "convex/values";

import type { Id } from "./_generated/dataModel";
import { mutation } from "./_generated/server";
import { assertCollectorToken } from "./lib/auth";
import { classifyContentPolicy } from "./lib/contentPolicy";
import { ensureJob } from "./lib/jobs";
import { recomputePublication } from "./lib/publication";
import { asciiSlug, cleanText } from "./lib/text";
import { sourceStatusValidator } from "./lib/validators";

const discoveredAnimeValidator = v.object({
  sourceAnimeKey: v.string(),
  sourceUrl: v.string(),
  title: v.string(),
  posterUrl: v.optional(v.string()),
  sourceStatus: sourceStatusValidator,
  latestEpisodeLabel: v.optional(v.string()),
});

const sourceEpisodeValidator = v.object({
  sourceEpisodeKey: v.string(),
  sourceUrl: v.string(),
  title: v.string(),
  number: v.number(),
  kind: v.union(v.literal("regular"), v.literal("special")),
});

async function findOrCreateAnime(
  ctx: Parameters<typeof recomputePublication>[0],
  title: string,
  fallbackKey: string
): Promise<{ animeId: import("./_generated/dataModel").Id<"anime">; created: boolean }> {
  const slug = asciiSlug(title) || fallbackKey;
  const existing = await ctx.db
    .query("anime")
    .withIndex("by_canonicalKey", (q) => q.eq("canonicalKey", slug))
    .unique();

  if (existing) {
    return { animeId: existing._id, created: false };
  }

  const now = Date.now();
  const animeId = await ctx.db.insert("anime", {
    canonicalKey: slug,
    slug,
    title: cleanText(title),
    type: "",
    genres: [],
    publicationStatus: "HIDDEN",
    sourceStatus: "UPCOMING",
    createdAt: now,
    updatedAt: now,
  });

  return { animeId, created: true };
}

export const upsertDiscoveryBatch = mutation({
  args: {
    token: v.string(),
    sourceKey: v.string(),
    items: v.array(discoveredAnimeValidator),
  },
  handler: async (ctx, args) => {
    assertCollectorToken(args.token);

    let createdAnime = 0;
    let createdSources = 0;
    const now = Date.now();

    for (const item of args.items) {
      const title = cleanText(item.title);
      if (!title) continue;

      const found = await findOrCreateAnime(
        ctx,
        title,
        `${args.sourceKey}-${item.sourceAnimeKey}`
      );
      if (found.created) createdAnime += 1;

      await ctx.db.patch(found.animeId, {
        title: title,
        posterUrl: item.posterUrl?.trim() || undefined,
        sourceStatus: item.sourceStatus,
        updatedAt: now,
      });

      const sourceLink = await ctx.db
        .query("animeSources")
        .withIndex("by_sourceKey_sourceAnimeKey", (q) =>
          q.eq("sourceKey", args.sourceKey).eq("sourceAnimeKey", item.sourceAnimeKey)
        )
        .unique();

      if (sourceLink) {
        await ctx.db.patch(sourceLink._id, {
          pageUrl: item.sourceUrl,
          sourceStatus: item.sourceStatus,
          lastSeenAt: now,
          updatedAt: now,
        });
      } else {
        await ctx.db.insert("animeSources", {
          animeId: found.animeId,
          sourceKey: args.sourceKey,
          sourceAnimeKey: item.sourceAnimeKey,
          pageUrl: item.sourceUrl,
          sourceStatus: item.sourceStatus,
          lastSeenAt: now,
          createdAt: now,
          updatedAt: now,
        });
        createdSources += 1;
      }

      await ensureJob(ctx, {
        sourceKey: args.sourceKey,
        type: "detail",
        dedupeKey: `detail:${args.sourceKey}:${item.sourceAnimeKey}`,
        payload: {
          sourceAnimeKey: item.sourceAnimeKey,
          sourceUrl: item.sourceUrl,
          fallbackStatus: item.sourceStatus,
        },
      });

      await recomputePublication(ctx, found.animeId);
    }

    return { createdAnime, createdSources, processed: args.items.length };
  },
});

const sitemapAnimeValidator = v.object({
  sourceAnimeKey: v.string(),
  sourceUrl: v.string(),
  title: v.string(),
  sourceStatus: sourceStatusValidator,
});

export const enqueueSitemapAnime = mutation({
  args: {
    token: v.string(),
    sourceKey: v.string(),
    items: v.array(sitemapAnimeValidator),
  },
  handler: async (ctx, args) => {
    assertCollectorToken(args.token);

    const now = Date.now();
    let createdAnime = 0;
    let createdSources = 0;
    let createdDetails = 0;

    for (const item of args.items) {
      const cleanTitle = cleanText(item.title);
      if (!cleanTitle) continue;

      const sourceLink = await ctx.db
        .query("animeSources")
        .withIndex("by_sourceKey_sourceAnimeKey", (q) =>
          q.eq("sourceKey", args.sourceKey).eq("sourceAnimeKey", item.sourceAnimeKey)
        )
        .unique();

      let animeId: Id<"anime">;
      if (sourceLink) {
        animeId = sourceLink.animeId;
        await ctx.db.patch(sourceLink._id, {
          lastSeenAt: now,
          updatedAt: now,
        });
      } else {
        const found = await findOrCreateAnime(
          ctx,
          cleanTitle,
          `${args.sourceKey}-${item.sourceAnimeKey}`
        );
        animeId = found.animeId;
        if (found.created) createdAnime += 1;

        // A sitemap only gives a placeholder title. Do not present the title
        // publicly until the detail job fills real metadata and a poster.
        await ctx.db.patch(animeId, {
          sourceStatus: item.sourceStatus,
          updatedAt: now,
        });

        await ctx.db.insert("animeSources", {
          animeId,
          sourceKey: args.sourceKey,
          sourceAnimeKey: item.sourceAnimeKey,
          pageUrl: item.sourceUrl,
          sourceStatus: item.sourceStatus,
          lastSeenAt: now,
          createdAt: now,
          updatedAt: now,
        });
        createdSources += 1;
      }

      const job = await ensureJob(ctx, {
        sourceKey: args.sourceKey,
        type: "detail",
        dedupeKey: `detail:${args.sourceKey}:${item.sourceAnimeKey}`,
        payload: {
          sourceAnimeKey: item.sourceAnimeKey,
          sourceUrl: item.sourceUrl,
          fallbackStatus: item.sourceStatus,
        },
      });
      if (job.created) createdDetails += 1;
    }

    return {
      processed: args.items.length,
      createdAnime,
      createdSources,
      createdDetails,
    };
  },
});

export const applyAnimeDetail = mutation({
  args: {
    token: v.string(),
    sourceKey: v.string(),
    sourceAnimeKey: v.string(),
    sourceUrl: v.string(),
    title: v.string(),
    alternativeTitle: v.optional(v.string()),
    synopsis: v.optional(v.string()),
    posterUrl: v.optional(v.string()),
    type: v.optional(v.string()),
    year: v.optional(v.number()),
    totalEpisodes: v.optional(v.number()),
    genres: v.array(v.string()),
    sourceStatus: sourceStatusValidator,
    episodes: v.array(sourceEpisodeValidator),
  },
  handler: async (ctx, args) => {
    assertCollectorToken(args.token);

    const now = Date.now();
    const title = cleanText(args.title);
    if (!title) throw new Error("Judul anime kosong");

    const sourceLink = await ctx.db
      .query("animeSources")
      .withIndex("by_sourceKey_sourceAnimeKey", (q) =>
        q.eq("sourceKey", args.sourceKey).eq("sourceAnimeKey", args.sourceAnimeKey)
      )
      .unique();

    let animeId: Id<"anime">;
    if (sourceLink) {
      animeId = sourceLink.animeId;
    } else {
      const found = await findOrCreateAnime(
        ctx,
        title,
        `${args.sourceKey}-${args.sourceAnimeKey}`
      );
      animeId = found.animeId;

      await ctx.db.insert("animeSources", {
        animeId,
        sourceKey: args.sourceKey,
        sourceAnimeKey: args.sourceAnimeKey,
        pageUrl: args.sourceUrl,
        sourceStatus: args.sourceStatus,
        totalEpisodes: args.totalEpisodes,
        lastSeenAt: now,
        createdAt: now,
        updatedAt: now,
      });
    }

    const genres = Array.from(new Set(args.genres.map(cleanText).filter(Boolean)));
    const policy = classifyContentPolicy({ title, genres });
    if (policy.blocked) {
      await ctx.db.patch(animeId, {
        publicationStatus: "HIDDEN",
        contentPolicy: "blocked",
        contentPolicyReason: policy.reason,
        contentPolicyAt: now,
        sourceStatus: args.sourceStatus,
        updatedAt: now,
      });

      return {
        animeId,
        createdEpisodes: 0,
        createdEpisodeSources: 0,
        queuedVerifications: 0,
        publicationStatus: "HIDDEN",
        blocked: true,
        matchedGenre: policy.matchedGenre,
      };
    }

    // Samehadaku is useful for episode coverage but its title/synopsis/poster
    // are often English. Keep the Indonesian metadata already supplied by an
    // Oploverz/Otakudesu/Kuramanime/Kuronime link; refreshing Samehadaku
    // episodes must not silently downgrade the public page.
    let preserveMetadata = false;
    if (args.sourceKey === "samehadaku") {
      const links = await ctx.db
        .query("animeSources")
        .withIndex("by_animeId", (q) => q.eq("animeId", animeId))
        .collect();
      preserveMetadata = links.some((link) => link.sourceKey !== "samehadaku");
    }

    await ctx.db.patch(animeId, {
      ...(preserveMetadata
        ? {}
        : {
            title,
            titleAlt: args.alternativeTitle?.trim() || undefined,
            synopsis: args.synopsis?.trim() || undefined,
            posterUrl: args.posterUrl?.trim() || undefined,
          }),
      type: args.type?.trim() || "",
      year: args.year,
      totalEpisodes: args.totalEpisodes,
      genres,
      sourceStatus: args.sourceStatus,
      // A title that is definitively safe should recover if an earlier,
      // overly broad policy version hid it (for example "Adult Cast").
      contentPolicy: undefined,
      contentPolicyReason: undefined,
      contentPolicyAt: undefined,
      updatedAt: now,
    });

    if (sourceLink) {
      await ctx.db.patch(sourceLink._id, {
        pageUrl: args.sourceUrl,
        sourceStatus: args.sourceStatus,
        totalEpisodes: args.totalEpisodes,
        lastSeenAt: now,
        updatedAt: now,
      });
    }

    let createdEpisodes = 0;
    let createdEpisodeSources = 0;
    let queuedVerifications = 0;

    for (const episode of args.episodes) {
      const episodeKey =
        episode.kind === "special"
          ? `s:${episode.sourceEpisodeKey}`
          : `e:${episode.number}`;

      const existingEpisode = await ctx.db
        .query("episodes")
        .withIndex("by_animeId_episodeKey", (q) =>
          q.eq("animeId", animeId).eq("episodeKey", episodeKey)
        )
        .unique();

      let episodeId: Id<"episodes">;
      if (existingEpisode) {
        episodeId = existingEpisode._id;
        await ctx.db.patch(episodeId, {
          title: cleanText(episode.title),
          number: episode.number,
          isSpecial: episode.kind === "special",
          updatedAt: now,
        });
      } else {
        episodeId = await ctx.db.insert("episodes", {
          animeId,
          episodeKey,
          number: episode.number,
          title: cleanText(episode.title),
          isSpecial: episode.kind === "special",
          status: "PENDING",
          createdAt: now,
          updatedAt: now,
        });
        createdEpisodes += 1;
      }

      const existingSource = await ctx.db
        .query("episodeSources")
        .withIndex("by_sourceKey_sourceEpisodeKey", (q) =>
          q
            .eq("sourceKey", args.sourceKey)
            .eq("sourceEpisodeKey", episode.sourceEpisodeKey)
        )
        .unique();

      if (existingSource) {
        await ctx.db.patch(existingSource._id, {
          episodeId,
          pageUrl: episode.sourceUrl,
          lastSeenAt: now,
          updatedAt: now,
        });
        continue;
      }

      const episodeSourceId = await ctx.db.insert("episodeSources", {
        episodeId,
        animeId,
        sourceKey: args.sourceKey,
        sourceEpisodeKey: episode.sourceEpisodeKey,
        pageUrl: episode.sourceUrl,
        lastSeenAt: now,
        createdAt: now,
        updatedAt: now,
      });
      createdEpisodeSources += 1;

      const episodeDoc = await ctx.db.get(episodeId);
      if (episodeDoc && episodeDoc.status !== "VERIFIED") {
        // Give every title a fair start: verify episode 1 for all titles
        // before the queue moves on to later episodes. Without this, a single
        // long series can consume the worker pool while new titles stay hidden.
        const job = await ensureJob(ctx, {
          sourceKey: args.sourceKey,
          type: "verify",
          dedupeKey: `verify:${args.sourceKey}:${episode.sourceEpisodeKey}`,
          payload: {
            animeId,
            episodeId,
            episodeSourceId,
            sourceEpisodeUrl: episode.sourceUrl,
          },
          // Completeness must not depend on delayed batches. Every missing
          // episode becomes claimable immediately so a completed title can
          // reach the full episode count without waiting hours.
          nextRunAt: now,
        });
        if (job.created) queuedVerifications += 1;
      }
    }

    const publicationStatus = await recomputePublication(ctx, animeId);
    return {
      animeId,
      createdEpisodes,
      createdEpisodeSources,
      queuedVerifications,
      publicationStatus,
    };
  },
});

export const saveStream = mutation({
  args: {
    token: v.string(),
    animeId: v.id("anime"),
    episodeId: v.id("episodes"),
    sourceKey: v.string(),
    quality: v.string(),
    server: v.string(),
    embedUrl: v.optional(v.string()),
    mediaUrl: v.string(),
    mediaType: v.union(v.literal("mp4"), v.literal("hls")),
    headers: v.record(v.string(), v.string()),
    bytesVerified: v.number(),
    expiresAt: v.number(),
  },
  handler: async (ctx, args) => {
    assertCollectorToken(args.token);

    const episode = await ctx.db.get(args.episodeId);
    if (!episode || episode.animeId !== args.animeId) {
      throw new Error("Episode tidak cocok dengan anime");
    }

    const anime = await ctx.db.get(args.animeId);
    if (!anime || anime.contentPolicy === "blocked") {
      return { publicationStatus: "HIDDEN", blocked: true };
    }

    const now = Date.now();
    const previousStreams = await ctx.db
      .query("streams")
      .withIndex("by_episodeId_verifiedAt", (q) =>
        q.eq("episodeId", args.episodeId)
      )
      .collect();

    for (const previous of previousStreams) {
      if (previous.sourceKey === args.sourceKey && previous.staleAt === undefined) {
        await ctx.db.patch(previous._id, { staleAt: now });
      }
    }

    await ctx.db.insert("streams", {
      episodeId: args.episodeId,
      animeId: args.animeId,
      sourceKey: args.sourceKey,
      quality: args.quality,
      server: args.server,
      embedUrl: args.embedUrl,
      mediaUrl: args.mediaUrl,
      mediaType: args.mediaType,
      playbackMode: "direct",
      headers: args.headers,
      bytesVerified: args.bytesVerified,
      verifiedAt: now,
      expiresAt: args.expiresAt,
      createdAt: now,
    });

    await ctx.db.patch(args.episodeId, {
      status: "VERIFIED",
      verifiedAt: now,
      nextVerificationAt: undefined,
      lastError: undefined,
      updatedAt: now,
    });

    const publicationStatus = await recomputePublication(ctx, args.animeId);
    return { publicationStatus };
  },
});

export const saveEmbedStream = mutation({
  args: {
    token: v.string(),
    animeId: v.id("anime"),
    episodeId: v.id("episodes"),
    sourceKey: v.string(),
    quality: v.string(),
    server: v.string(),
    embedUrl: v.string(),
  },
  handler: async (ctx, args) => {
    assertCollectorToken(args.token);

    const episode = await ctx.db.get(args.episodeId);
    if (!episode || episode.animeId !== args.animeId) {
      throw new Error("Episode tidak cocok dengan anime");
    }

    const anime = await ctx.db.get(args.animeId);
    if (!anime || anime.contentPolicy === "blocked") {
      return { publicationStatus: "HIDDEN", blocked: true };
    }

    let parsedEmbed: URL;
    try {
      parsedEmbed = new URL(args.embedUrl);
    } catch {
      throw new Error("URL embed tidak valid");
    }
    if (parsedEmbed.protocol !== "https:") {
      throw new Error("URL embed harus menggunakan HTTPS");
    }

    const now = Date.now();
    const previousStreams = await ctx.db
      .query("streams")
      .withIndex("by_episodeId_verifiedAt", (q) =>
        q.eq("episodeId", args.episodeId)
      )
      .collect();

    for (const previous of previousStreams) {
      if (previous.sourceKey === args.sourceKey && previous.staleAt === undefined) {
        await ctx.db.patch(previous._id, { staleAt: now });
      }
    }

    await ctx.db.insert("streams", {
      episodeId: args.episodeId,
      animeId: args.animeId,
      sourceKey: args.sourceKey,
      quality: args.quality,
      server: args.server,
      embedUrl: args.embedUrl,
      mediaUrl: "",
      mediaType: "mp4",
      playbackMode: "embed",
      headers: {},
      bytesVerified: 0,
      verifiedAt: now,
      expiresAt: now,
      createdAt: now,
    });

    await ctx.db.patch(args.episodeId, {
      status: "VERIFIED",
      verifiedAt: now,
      nextVerificationAt: undefined,
      lastError: undefined,
      updatedAt: now,
    });

    const publicationStatus = await recomputePublication(ctx, args.animeId);
    return { publicationStatus, playbackMode: "embed" as const };
  },
});

export const mergeDuplicate = mutation({
  args: {
    token: v.string(),
    keepAnimeId: v.id("anime"),
    dropAnimeId: v.id("anime"),
  },
  handler: async (ctx, args) => {
    assertCollectorToken(args.token);
    if (args.keepAnimeId === args.dropAnimeId) {
      throw new Error("Anime yang digabung harus berbeda");
    }

    const keep = await ctx.db.get(args.keepAnimeId);
    const drop = await ctx.db.get(args.dropAnimeId);
    if (!keep || !drop) throw new Error("Anime tidak ditemukan");

    const dropSources = await ctx.db
      .query("animeSources")
      .withIndex("by_animeId", (q) => q.eq("animeId", args.dropAnimeId))
      .collect();
    for (const source of dropSources) {
      const existing = await ctx.db
        .query("animeSources")
        .withIndex("by_sourceKey_sourceAnimeKey", (q) =>
          q.eq("sourceKey", source.sourceKey).eq("sourceAnimeKey", source.sourceAnimeKey)
        )
        .unique();
      if (existing && existing._id !== source._id) {
        await ctx.db.delete(source._id);
      } else {
        await ctx.db.patch(source._id, {
          animeId: args.keepAnimeId,
          updatedAt: Date.now(),
        });
      }
    }

    const dropEpisodes = await ctx.db
      .query("episodes")
      .withIndex("by_animeId_episodeKey", (q) => q.eq("animeId", args.dropAnimeId))
      .collect();
    for (const dropEpisode of dropEpisodes) {
      const keepEpisode = await ctx.db
        .query("episodes")
        .withIndex("by_animeId_episodeKey", (q) =>
          q.eq("animeId", args.keepAnimeId).eq("episodeKey", dropEpisode.episodeKey)
        )
        .unique();

      if (!keepEpisode) {
        await ctx.db.patch(dropEpisode._id, {
          animeId: args.keepAnimeId,
          updatedAt: Date.now(),
        });
        continue;
      }

      const streams = await ctx.db
        .query("streams")
        .withIndex("by_episodeId_verifiedAt", (q) => q.eq("episodeId", dropEpisode._id))
        .collect();
      for (const stream of streams) {
        await ctx.db.patch(stream._id, {
          animeId: args.keepAnimeId,
          episodeId: keepEpisode._id,
        });
      }

      const sources = await ctx.db
        .query("episodeSources")
        .withIndex("by_episodeId", (q) => q.eq("episodeId", dropEpisode._id))
        .collect();
      for (const source of sources) {
        const existing = await ctx.db
          .query("episodeSources")
          .withIndex("by_sourceKey_sourceEpisodeKey", (q) =>
            q.eq("sourceKey", source.sourceKey).eq("sourceEpisodeKey", source.sourceEpisodeKey)
          )
          .unique();
        if (existing && existing._id !== source._id) {
          await ctx.db.delete(source._id);
        } else {
          await ctx.db.patch(source._id, {
            animeId: args.keepAnimeId,
            episodeId: keepEpisode._id,
            updatedAt: Date.now(),
          });
        }
      }

      await ctx.db.delete(dropEpisode._id);
    }

    await ctx.db.delete(args.dropAnimeId);
    await recomputePublication(ctx, args.keepAnimeId);
    return { merged: true };
  },
});

export const markVerificationFailure = mutation({
  args: {
    token: v.string(),
    episodeId: v.id("episodes"),
    error: v.string(),
    nextVerificationAt: v.number(),
  },
  handler: async (ctx, args) => {
    assertCollectorToken(args.token);

    const episode = await ctx.db.get(args.episodeId);
    if (!episode || episode.status === "VERIFIED") {
      return null;
    }

    await ctx.db.patch(args.episodeId, {
      status: "PENDING",
      lastError: args.error.slice(0, 500),
      nextVerificationAt: args.nextVerificationAt,
      updatedAt: Date.now(),
    });

    return null;
  },
});

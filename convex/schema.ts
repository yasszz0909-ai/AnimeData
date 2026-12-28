import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

import {
  episodeStatusValidator,
  jobStatusValidator,
  jobTypeValidator,
  publicationStatusValidator,
  sourceStatusValidator,
} from "./lib/validators";

export default defineSchema({
  anime: defineTable({
    canonicalKey: v.string(),
    slug: v.string(),
    title: v.string(),
    titleAlt: v.optional(v.string()),
    synopsis: v.optional(v.string()),
    posterUrl: v.optional(v.string()),
    year: v.optional(v.number()),
    type: v.string(),
    genres: v.array(v.string()),
    totalEpisodes: v.optional(v.number()),
    regularEpisodeCount: v.optional(v.number()),
    verifiedEpisodeCount: v.optional(v.number()),
    publicationStatus: publicationStatusValidator,
    contentPolicy: v.optional(v.literal("blocked")),
    contentPolicyReason: v.optional(v.string()),
    contentPolicyAt: v.optional(v.number()),
    sourceStatus: sourceStatusValidator,
    firstAiredAt: v.optional(v.number()),
    lastEpisodeAt: v.optional(v.number()),
    lastVerifiedAt: v.optional(v.number()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_canonicalKey", ["canonicalKey"])
    .index("by_slug", ["slug"])
    .index("by_publicationStatus_updatedAt", [
      "publicationStatus",
      "updatedAt",
    ])
    .searchIndex("search_title", {
      searchField: "title",
      filterFields: ["publicationStatus", "sourceStatus"],
    }),

  animeSources: defineTable({
    animeId: v.id("anime"),
    sourceKey: v.string(),
    sourceAnimeKey: v.string(),
    pageUrl: v.string(),
    sourceStatus: sourceStatusValidator,
    totalEpisodes: v.optional(v.number()),
    lastSeenAt: v.number(),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_animeId", ["animeId"])
    .index("by_sourceKey_sourceAnimeKey", ["sourceKey", "sourceAnimeKey"]),

  episodes: defineTable({
    animeId: v.id("anime"),
    episodeKey: v.string(),
    number: v.optional(v.number()),
    title: v.optional(v.string()),
    isSpecial: v.boolean(),
    status: episodeStatusValidator,
    nextVerificationAt: v.optional(v.number()),
    lastError: v.optional(v.string()),
    verifiedAt: v.optional(v.number()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_animeId_episodeKey", ["animeId", "episodeKey"])
    .index("by_status_nextVerificationAt", [
      "status",
      "nextVerificationAt",
    ]),

  episodeSources: defineTable({
    episodeId: v.id("episodes"),
    animeId: v.id("anime"),
    sourceKey: v.string(),
    sourceEpisodeKey: v.string(),
    pageUrl: v.string(),
    lastSeenAt: v.number(),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_episodeId", ["episodeId"])
    .index("by_sourceKey_sourceEpisodeKey", [
      "sourceKey",
      "sourceEpisodeKey",
    ]),

  streams: defineTable({
    episodeId: v.id("episodes"),
    animeId: v.id("anime"),
    sourceKey: v.string(),
    quality: v.string(),
    server: v.string(),
    embedUrl: v.optional(v.string()),
    mediaUrl: v.string(),
    mediaType: v.union(v.literal("mp4"), v.literal("hls")),
    playbackMode: v.optional(v.union(v.literal("direct"), v.literal("embed"))),
    headers: v.record(v.string(), v.string()),
    bytesVerified: v.number(),
    verifiedAt: v.number(),
    expiresAt: v.number(),
    staleAt: v.optional(v.number()),
    createdAt: v.number(),
  }).index("by_episodeId_verifiedAt", ["episodeId", "verifiedAt"]),

  jobs: defineTable({
    sourceKey: v.string(),
    type: jobTypeValidator,
    status: jobStatusValidator,
    payload: v.any(),
    dedupeKey: v.string(),
    attempts: v.number(),
    nextRunAt: v.number(),
    leaseOwner: v.optional(v.string()),
    leaseUntil: v.optional(v.number()),
    lastError: v.optional(v.string()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_status_nextRunAt", ["status", "nextRunAt"])
    .index("by_status_type_nextRunAt", ["status", "type", "nextRunAt"])
    .index("by_status_leaseUntil", ["status", "leaseUntil"])
    .index("by_sourceKey_status", ["sourceKey", "status"])
    .index("by_source_status_type_nextRunAt", [
      "sourceKey",
      "status",
      "type",
      "nextRunAt",
    ])
    .index("by_source_status_leaseUntil", [
      "sourceKey",
      "status",
      "leaseUntil",
    ])
    .index("by_dedupeKey", ["dedupeKey"]),

  runs: defineTable({
    runKey: v.string(),
    startedAt: v.number(),
    finishedAt: v.optional(v.number()),
    processed: v.number(),
    verified: v.number(),
    failed: v.number(),
    summary: v.optional(v.any()),
  })
    .index("by_runKey", ["runKey"])
    .index("by_startedAt", ["startedAt"]),

  syncState: defineTable({
    sourceKey: v.string(),
    cursor: v.optional(v.string()),
    lastDiscoveryAt: v.optional(v.number()),
    backoffUntil: v.optional(v.number()),
    updatedAt: v.number(),
  }).index("by_sourceKey", ["sourceKey"]),
});

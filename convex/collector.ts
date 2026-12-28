import { v } from "convex/values";

import type { Doc } from "./_generated/dataModel";
import { query } from "./_generated/server";
import { mutation } from "./_generated/server";
import { assertCollectorToken } from "./lib/auth";
import { ensureJob } from "./lib/jobs";
import { recomputePublication } from "./lib/publication";

const DEFAULT_LEASE_MS = 5 * 60 * 1000;

export const claimJobs = mutation({
  args: {
    token: v.string(),
    workerId: v.string(),
    limit: v.optional(v.number()),
    leaseMs: v.optional(v.number()),
    // A worker that only supports some sources must not lease the rest. The
    // old behavior claimed globally and then dropped unsupported jobs, which
    // starved the source-specific queue without making progress.
    sourceKeys: v.optional(v.array(v.string())),
  },
  handler: async (ctx, args) => {
    assertCollectorToken(args.token);

    const now = Date.now();
    const limit = Math.min(Math.max(args.limit ?? 5, 1), 50);
    const leaseMs = Math.min(
      Math.max(args.leaseMs ?? DEFAULT_LEASE_MS, 30_000),
      30 * 60 * 1000
    );
    const sourceKeys = args.sourceKeys
      ?.map((sourceKey) => sourceKey.trim())
      .filter(Boolean);

    const expired: Doc<"jobs">[] = [];
    if (sourceKeys?.length) {
      for (const sourceKey of sourceKeys) {
        const rows = await ctx.db
          .query("jobs")
          .withIndex("by_source_status_leaseUntil", (q) =>
            q
              .eq("sourceKey", sourceKey)
              .eq("status", "RUNNING")
              .lte("leaseUntil", now)
          )
          .order("asc")
          .take(limit - expired.length);
        expired.push(...rows);
        if (expired.length >= limit) break;
      }
    } else {
      const rows = await ctx.db
        .query("jobs")
        .withIndex("by_status_leaseUntil", (q) =>
          q.eq("status", "RUNNING").lte("leaseUntil", now)
        )
        .order("asc")
        .take(limit);
      expired.push(...rows);
    }

    const selected = [...expired];

    // Finish verification first so an anime can become PLAYABLE before we
    // spend time collecting more detail. Discovery is the lowest priority.
    for (const type of ["verify", "detail", "discover"] as const) {
      if (selected.length >= limit) break;

      if (sourceKeys?.length) {
        for (const sourceKey of sourceKeys) {
          if (selected.length >= limit) break;
          const due = await ctx.db
            .query("jobs")
            .withIndex("by_source_status_type_nextRunAt", (q) =>
              q
                .eq("sourceKey", sourceKey)
                .eq("status", "QUEUED")
                .eq("type", type)
                .lte("nextRunAt", now)
            )
            .order("asc")
            .take(limit - selected.length);
          selected.push(...due);
        }
      } else {
        const due = await ctx.db
          .query("jobs")
          .withIndex("by_status_type_nextRunAt", (q) =>
            q
              .eq("status", "QUEUED")
              .eq("type", type)
              .lte("nextRunAt", now)
          )
          .order("asc")
          .take(limit - selected.length);
        selected.push(...due);
      }
    }

    const claimed = [] as Array<Record<string, unknown>>;

    for (const job of selected) {
      await ctx.db.patch(job._id, {
        status: "RUNNING",
        attempts: job.attempts + 1,
        leaseOwner: args.workerId,
        leaseUntil: now + leaseMs,
        updatedAt: now,
      });

      claimed.push({
        id: job._id,
        type: job.type,
        sourceKey: job.sourceKey,
        payload: job.payload,
        attempts: job.attempts + 1,
      });
    }

    return claimed;
  },
});

export const deferLaterVerifications = mutation({
  args: {
    token: v.string(),
    until: v.number(),
    paginationOpts: v.optional(v.any()),
  },
  handler: async (ctx, args) => {
    assertCollectorToken(args.token);
    const paginationOpts = args.paginationOpts ?? {
      numItems: 500,
      cursor: null,
    };
    const page = await ctx.db
      .query("jobs")
      .withIndex("by_status_type_nextRunAt", (q) =>
        q.eq("status", "QUEUED").eq("type", "verify")
      )
      .order("asc")
      .paginate(paginationOpts);

    let deferred = 0;
    for (const job of page.page) {
      const payload = job.payload as { episodeId?: string } | undefined;
      const episodeId = payload?.episodeId;
      if (!episodeId) continue;
      const episode = await ctx.db.get(episodeId as never);
      if (!episode) continue;
      const episodeDoc = episode as {
        number?: number;
        animeId?: string;
      };
      const anime = episodeDoc.animeId
        ? await ctx.db.get(episodeDoc.animeId as never)
        : null;
      const animeDoc = anime as { publicationStatus?: string } | null;
      if (
        (typeof episodeDoc.number === "number" && episodeDoc.number > 1) ||
        animeDoc?.publicationStatus === "PLAYABLE"
      ) {
        await ctx.db.patch(job._id, {
          nextRunAt: Math.max(job.nextRunAt, args.until),
          updatedAt: Date.now(),
        });
        deferred += 1;
      }
    }

    return {
      scanned: page.page.length,
      deferred,
      isDone: page.isDone,
      continueCursor: page.continueCursor,
    };
  },
});

export const enqueueJob = mutation({
  args: {
    token: v.string(),
    sourceKey: v.string(),
    type: v.union(
      v.literal("discover"),
      v.literal("detail"),
      v.literal("verify")
    ),
    dedupeKey: v.string(),
    payload: v.any(),
    nextRunAt: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    assertCollectorToken(args.token);

    return await ensureJob(ctx, {
      sourceKey: args.sourceKey,
      type: args.type,
      dedupeKey: args.dedupeKey,
      payload: args.payload,
      nextRunAt: args.nextRunAt,
    });
  },
});

export const stats = query({
  args: {
    token: v.string(),
  },
  handler: async (ctx, args) => {
    assertCollectorToken(args.token);

    const [animeRows, episodeRows, jobRows, streamRows] = await Promise.all([
      ctx.db.query("anime").collect(),
      ctx.db.query("episodes").collect(),
      ctx.db.query("jobs").collect(),
      ctx.db.query("streams").collect(),
    ]);

    const countBy = <T extends string>(values: T[]) => {
      const counts: Record<string, number> = {};
      for (const value of values) counts[value] = (counts[value] ?? 0) + 1;
      return counts;
    };

    const jobsBySourceType: Record<string, number> = {};
    const queuedBySourceType: Record<string, number> = {};
    const failedBySourceType: Record<string, number> = {};
    const errors: Record<string, number> = {};

    for (const job of jobRows) {
      const key = `${job.sourceKey}:${job.type}`;
      jobsBySourceType[key] = (jobsBySourceType[key] ?? 0) + 1;
      if (job.status === "QUEUED") {
        queuedBySourceType[key] = (queuedBySourceType[key] ?? 0) + 1;
      }
      if (job.status === "FAILED") {
        failedBySourceType[key] = (failedBySourceType[key] ?? 0) + 1;
      }
      if (job.lastError) {
        const message = job.lastError.slice(0, 120);
        errors[message] = (errors[message] ?? 0) + 1;
      }
    }

    const failedSamples = jobRows
      .filter((job) => job.status === "FAILED" && job.type === "verify")
      .slice(0, 10)
      .map((job) => {
        const payload =
          job.payload && typeof job.payload === "object"
            ? (job.payload as Record<string, unknown>)
            : {};
        return {
          sourceKey: job.sourceKey,
          error: job.lastError,
          episodeId: payload.episodeId,
          sourceEpisodeUrl: payload.sourceEpisodeUrl,
        };
      });

    const hostErrorSamples: Array<{
      sourceKey: string;
      status: string;
      error?: string;
      sourceEpisodeUrl?: unknown;
    }> = [];
    const seenHostErrors = new Set<string>();
    for (const job of jobRows) {
      if (
        job.type !== "verify" ||
        !job.lastError?.startsWith("Host embed belum didukung") ||
        seenHostErrors.has(job.lastError)
      ) {
        continue;
      }
      seenHostErrors.add(job.lastError);
      const payload =
        job.payload && typeof job.payload === "object"
          ? (job.payload as Record<string, unknown>)
          : {};
      hostErrorSamples.push({
        sourceKey: job.sourceKey,
        status: job.status,
        error: job.lastError,
        sourceEpisodeUrl: payload.sourceEpisodeUrl,
      });
      if (hostErrorSamples.length >= 8) break;
    }

    return {
      anime: {
        total: animeRows.length,
        publication: countBy(animeRows.map((row) => row.publicationStatus)),
        blocked: animeRows.filter((row) => row.contentPolicy === "blocked").length,
        bySourceStatus: countBy(animeRows.map((row) => row.sourceStatus)),
      },
      episodes: countBy(episodeRows.map((row) => row.status)),
      jobs: {
        total: jobRows.length,
        status: countBy(jobRows.map((row) => row.status)),
        bySourceType: jobsBySourceType,
        queuedBySourceType,
        failedBySourceType,
        failedSamples,
        hostErrorSamples,
        topErrors: Object.entries(errors)
          .sort((a, b) => b[1] - a[1])
          .slice(0, 5),
      },
      streams: {
        total: streamRows.length,
        stale: streamRows.filter((row) => row.staleAt !== undefined).length,
        withEmbed: streamRows.filter((row) => Boolean(row.embedUrl)).length,
      },
    };
  },
});

export const recomputePublicationBatch = mutation({
  args: {
    token: v.string(),
    cursor: v.optional(v.union(v.string(), v.null())),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    assertCollectorToken(args.token);
    const limit = Math.min(Math.max(args.limit ?? 25, 1), 100);
    const page = await ctx.db
      .query("anime")
      .paginate({ numItems: limit, cursor: args.cursor ?? null });

    let playable = 0;
    let hidden = 0;
    let comingSoon = 0;
    for (const anime of page.page) {
      const status = await recomputePublication(ctx, anime._id);
      if (status === "PLAYABLE") playable += 1;
      else if (status === "COMING_SOON") comingSoon += 1;
      else hidden += 1;
    }
    return {
      processed: page.page.length,
      playable,
      hidden,
      comingSoon,
      isDone: page.isDone,
      continueCursor: page.continueCursor,
    };
  },
});

export const recomputeAllPublications = mutation({
  args: { token: v.string() },
  handler: async (ctx, args) => {
    assertCollectorToken(args.token);
    const animeRows = await ctx.db.query("anime").collect();
    let playable = 0;
    let hidden = 0;
    let comingSoon = 0;
    for (const anime of animeRows) {
      const status = await recomputePublication(ctx, anime._id);
      if (status === "PLAYABLE") playable += 1;
      else if (status === "COMING_SOON") comingSoon += 1;
      else hidden += 1;
    }
    return { total: animeRows.length, playable, hidden, comingSoon };
  },
});

export const requeueFailedVerifications = mutation({
  args: {
    token: v.string(),
    olderThanMs: v.optional(v.number()),
    sourceKeys: v.optional(v.array(v.string())),
  },
  handler: async (ctx, args) => {
    assertCollectorToken(args.token);

    const now = Date.now();
    const cutoff = now - Math.max(args.olderThanMs ?? 0, 0);
    const allowed = args.sourceKeys
      ? new Set(args.sourceKeys.map((value) => value.toLowerCase()))
      : null;

    const failedJobs = await ctx.db
      .query("jobs")
      .withIndex("by_status_type_nextRunAt", (q) =>
        q.eq("status", "FAILED").eq("type", "verify")
      )
      .collect();

    let requeued = 0;
    for (const job of failedJobs) {
      if (job.updatedAt > cutoff) continue;
      if (allowed && !allowed.has(job.sourceKey.toLowerCase())) continue;
      await ctx.db.patch(job._id, {
        status: "QUEUED",
        attempts: 0,
        nextRunAt: now,
        updatedAt: now,
      });
      requeued += 1;
    }

    return { requeued };
  },
});

export const purgeInvalidVerificationJobs = mutation({
  args: {
    token: v.string(),
    sourceKey: v.string(),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    assertCollectorToken(args.token);
    const limit = Math.min(Math.max(args.limit ?? 500, 1), 1000);
    let deleted = 0;
    let scanned = 0;

    for (const status of ["FAILED", "QUEUED"] as const) {
      if (deleted >= limit) break;
      const rows = await ctx.db
        .query("jobs")
        .withIndex("by_source_status_type_nextRunAt", (q) =>
          q
            .eq("sourceKey", args.sourceKey)
            .eq("status", status)
            .eq("type", "verify")
        )
        .take(Math.min(limit - deleted, 500));
      scanned += rows.length;

      for (const job of rows) {
        // Only a confirmed 404 is permanently unusable. Transient 403/network
        // errors keep their normal retry path.
        if (!/404/.test(job.lastError ?? "")) continue;
        await ctx.db.delete(job._id);
        deleted += 1;
        if (deleted >= limit) break;
      }
    }

    return { scanned, deleted };
  },
});

export const completeJob = mutation({
  args: {
    token: v.string(),
    jobId: v.id("jobs"),
    status: v.union(v.literal("DONE"), v.literal("QUEUED"), v.literal("FAILED")),
    nextRunAt: v.optional(v.number()),
    lastError: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    assertCollectorToken(args.token);

    const job = await ctx.db.get(args.jobId);
    if (!job) {
      throw new Error("Job tidak ditemukan");
    }

    await ctx.db.patch(job._id, {
      status: args.status,
      nextRunAt: args.nextRunAt ?? job.nextRunAt,
      lastError: args.lastError,
      leaseOwner: undefined,
      leaseUntil: undefined,
      updatedAt: Date.now(),
    });

    return null;
  },
});

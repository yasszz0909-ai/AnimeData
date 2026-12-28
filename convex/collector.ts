import { v } from "convex/values";

import { mutation } from "./_generated/server";
import { assertCollectorToken } from "./lib/auth";
import { ensureJob } from "./lib/jobs";

const DEFAULT_LEASE_MS = 5 * 60 * 1000;

export const claimJobs = mutation({
  args: {
    token: v.string(),
    workerId: v.string(),
    limit: v.optional(v.number()),
    leaseMs: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    assertCollectorToken(args.token);

    const now = Date.now();
    const limit = Math.min(Math.max(args.limit ?? 5, 1), 50);
    const leaseMs = Math.min(
      Math.max(args.leaseMs ?? DEFAULT_LEASE_MS, 30_000),
      30 * 60 * 1000
    );

    const expired = await ctx.db
      .query("jobs")
      .withIndex("by_status_leaseUntil", (q) =>
        q.eq("status", "RUNNING").lte("leaseUntil", now)
      )
      .order("asc")
      .take(limit);

    const selected = [...expired];

    // Finish verification first so an anime can become PLAYABLE before we
    // spend time collecting more detail. Discovery is the lowest priority.
    for (const type of ["verify", "detail", "discover"] as const) {
      if (selected.length >= limit) break;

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

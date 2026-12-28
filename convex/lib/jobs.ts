import type { Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";

interface EnqueueJobInput {
  sourceKey: string;
  type: "discover" | "detail" | "verify";
  dedupeKey: string;
  payload: unknown;
  nextRunAt?: number;
}

async function ensureJob(ctx: MutationCtx, input: EnqueueJobInput): Promise<{
  jobId: Id<"jobs">;
  created: boolean;
}> {
  const existing = await ctx.db
    .query("jobs")
    .withIndex("by_dedupeKey", (q) => q.eq("dedupeKey", input.dedupeKey))
    .unique();

  if (existing) {
    return { jobId: existing._id, created: false };
  }

  const now = Date.now();
  const jobId = await ctx.db.insert("jobs", {
    sourceKey: input.sourceKey,
    type: input.type,
    status: "QUEUED",
    payload: input.payload,
    dedupeKey: input.dedupeKey,
    attempts: 0,
    nextRunAt: input.nextRunAt ?? now,
    createdAt: now,
    updatedAt: now,
  });

  return { jobId, created: true };
}

export { ensureJob };

import { v } from "convex/values";

import { mutation } from "./_generated/server";
import { assertCollectorToken } from "./lib/auth";
import { classifyContentPolicy } from "./lib/contentPolicy";

/**
 * One-off/operational audit for rows that predate the content policy.
 * Safe to run repeatedly: already-blocked rows stay blocked and hidden.
 */
export const auditCatalog = mutation({
  args: {
    token: v.string(),
  },
  handler: async (ctx, args) => {
    assertCollectorToken(args.token);

    const rows = await ctx.db.query("anime").collect();
    let scanned = 0;
    let newlyBlocked = 0;
    let hidden = 0;
    const now = Date.now();

    for (const anime of rows) {
      scanned += 1;
      const policy = classifyContentPolicy({
        title: anime.title,
        genres: anime.genres,
      });

      if (!policy.blocked) continue;

      await ctx.db.patch(anime._id, {
        publicationStatus: "HIDDEN",
        contentPolicy: "blocked",
        contentPolicyReason: policy.reason,
        contentPolicyAt: anime.contentPolicyAt ?? now,
        updatedAt: now,
      });
      hidden += 1;
      if (anime.contentPolicy !== "blocked") newlyBlocked += 1;
    }

    return { scanned, newlyBlocked, hidden };
  },
});

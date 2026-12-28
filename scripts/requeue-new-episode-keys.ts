import { ConvexHttpClient } from "convex/browser";
import { anyApi } from "convex/server";

import { SUPPORTED_SOURCE_KEYS } from "../src/sources";
import { createAdapter } from "../src/sources";

/**
 * Re-read every source listing with fresh episode identifiers. This is needed
 * when old verification work was deferred or tied to broken numeric keys:
 * new episodeSources produce new verification jobs immediately, so public
 * titles can reach their full episode count without waiting for the old queue.
 */
const token = process.env.COLLECTOR_TOKEN;
if (!token) throw new Error("COLLECTOR_TOKEN wajib diisi");
const convexUrl = process.env.CONVEX_URL ?? "https://dusty-cobra-153.convex.cloud";
const prefix = process.env.REPARSE_EPISODE_PREFIX ?? "r2:";
const maxPages = Number(process.env.REPARSE_MAX_PAGES ?? "500");
const requested = (process.env.REPARSE_SOURCE ?? SUPPORTED_SOURCE_KEYS.join(","))
  .split(",")
  .map((value) => value.trim().toLowerCase())
  .filter(Boolean);
const client = new ConvexHttpClient(convexUrl);
const api = anyApi;

async function discover(sourceKey: string) {
  const adapter = createAdapter(sourceKey);
  if (!adapter) throw new Error(`Sumber tidak didukung: ${sourceKey}`);
  const items = new Map<string, { sourceId: string; title: string }>();
  for (const section of ["ongoing", "completed"] as const) {
    for (let page = 1; page <= maxPages; page += 1) {
      const result = await adapter.discoverPage(section, page);
      for (const item of result.items) {
        if (!items.has(item.sourceId)) {
          items.set(item.sourceId, { sourceId: item.sourceId, title: item.title });
        }
      }
      console.log(
        `[${sourceKey}] ${section} page ${page}: ${result.items.length} items, total ${items.size}`
      );
      if (!result.hasNextPage || result.items.length === 0) break;
    }
  }
  return [...items.values()];
}

async function enqueue(sourceKey: string, items: Array<{ sourceId: string }>) {
  let queued = 0;
  for (let index = 0; index < items.length; index += 25) {
    await Promise.all(
      items.slice(index, index + 25).map(async (item) => {
        await client.mutation(api.collector.enqueueJob, {
          token,
          sourceKey,
          type: "detail",
          dedupeKey: `reparse:${prefix}:detail:${sourceKey}:${item.sourceId}`,
          payload: {
            sourceAnimeKey: item.sourceId,
            fallbackStatus: "ONGOING",
            episodeKeyPrefix: prefix,
          },
          nextRunAt: Date.now(),
        });
        queued += 1;
      })
    );
    console.log(`[${sourceKey}] queued ${queued}/${items.length}`);
  }
}

for (const sourceKey of requested) {
  const items = await discover(sourceKey);
  await enqueue(sourceKey, items);
}

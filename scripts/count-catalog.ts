import { ConvexHttpClient } from "convex/browser";
import { anyApi } from "convex/server";

const url = process.env.CONVEX_URL ?? "https://expert-aardvark-101.convex.cloud";
const statuses = (process.argv.slice(2) as Array<"PLAYABLE" | "COMING_SOON">).length
  ? (process.argv.slice(2) as Array<"PLAYABLE" | "COMING_SOON">)
  : (["PLAYABLE", "COMING_SOON"] as const);
const client = new ConvexHttpClient(url);

for (const status of statuses) {
  let cursor: string | null = null;
  let count = 0;
  for (let page = 0; page < 1000; page += 1) {
    const result = (await client.query(anyApi.catalog.list, {
      publicationStatus: status,
      paginationOpts: { numItems: 100, cursor },
    })) as { page: unknown[]; isDone: boolean; continueCursor: string };
    count += result.page.length;
    if (result.isDone) break;
    cursor = result.continueCursor;
  }
  console.log(`${status}: ${count}`);
}

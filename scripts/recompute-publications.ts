import { ConvexHttpClient } from "convex/browser";
import { anyApi } from "convex/server";

const token = process.env.COLLECTOR_TOKEN;
if (!token) throw new Error("COLLECTOR_TOKEN wajib diisi");
const client = new ConvexHttpClient(process.env.CONVEX_URL ?? "https://dusty-cobra-153.convex.cloud");
let cursor: string | null = null;
const total = { processed: 0, playable: 0, hidden: 0, comingSoon: 0 };
for (;;) {
  const result = (await client.mutation(anyApi.collector.recomputePublicationBatch, {
    token,
    cursor,
    limit: 25,
  })) as {
    processed: number;
    playable: number;
    hidden: number;
    comingSoon: number;
    isDone: boolean;
    continueCursor: string;
  };
  total.processed += result.processed;
  total.playable += result.playable;
  total.hidden += result.hidden;
  total.comingSoon += result.comingSoon;
  if (result.isDone) break;
  cursor = result.continueCursor;
}
console.log(JSON.stringify(total));

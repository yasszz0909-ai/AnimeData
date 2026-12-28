import { ConvexHttpClient } from "convex/browser";
import { anyApi } from "convex/server";

const url = process.env.CONVEX_URL ?? "https://dusty-cobra-153.convex.cloud";
const token = process.env.COLLECTOR_TOKEN;
if (!token) throw new Error("COLLECTOR_TOKEN wajib diisi");
const sourceKey = (process.env.PURGE_SOURCE ?? "samehadaku").trim();
const client = new ConvexHttpClient(url);

let total = 0;
for (let round = 0; round < 50; round += 1) {
  const result = (await client.mutation(
    anyApi.collector.purgeInvalidVerificationJobs,
    { token, sourceKey, limit: 500 }
  )) as { scanned: number; deleted: number };
  total += result.deleted;
  console.log(
    `${sourceKey} ronde ${round + 1}: scan=${result.scanned} hapus=${result.deleted} total=${total}`
  );
  if (result.deleted === 0 || result.scanned === 0) break;
}

console.log(`${sourceKey}: ${total} job verifikasi 404 dihapus`);

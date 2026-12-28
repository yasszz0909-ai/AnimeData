import { ConvexHttpClient } from "convex/browser";
import { anyApi } from "convex/server";

const token = process.env.COLLECTOR_TOKEN;
const keepSlug = process.env.MERGE_KEEP_SLUG?.trim();
const dropId = process.env.MERGE_DROP_ID?.trim();
if (!token || !keepSlug || !dropId) throw new Error("COLLECTOR_TOKEN, MERGE_KEEP_SLUG, MERGE_DROP_ID wajib");

const client = new ConvexHttpClient(process.env.CONVEX_URL ?? "https://dusty-cobra-153.convex.cloud");
const detail = (await client.query(anyApi.catalog.get, { slug: keepSlug })) as
  | { anime: { id: string; title: string } }
  | null;
if (!detail) throw new Error(`Judul publik tidak ditemukan: ${keepSlug}`);

const result = await client.mutation(anyApi.ingest.mergeDuplicate, {
  token,
  keepAnimeId: detail.anime.id,
  dropAnimeId: dropId,
});
console.log(JSON.stringify({ keep: detail.anime, result }));

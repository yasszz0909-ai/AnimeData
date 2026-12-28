import { ConvexHttpClient } from "convex/browser";
import { anyApi } from "convex/server";
const client = new ConvexHttpClient(process.env.CONVEX_URL ?? "https://dusty-cobra-153.convex.cloud");
const rows = (await client.query(anyApi.catalog.search, { text: process.env.TITLE ?? "chii fuyo", limit: 10 })) as Array<Record<string, unknown>>;
console.log(JSON.stringify(rows, null, 2));

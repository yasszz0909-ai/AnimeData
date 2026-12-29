import { createClient } from "@libsql/client";

import { resolveFreshPlaybackMedia } from "../../yas-hub/src/lib/animehub/playback-source";

const client = createClient({ url: process.env.TURSO_DATABASE_URL! });

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return "(invalid)";
  }
}

const perHost = Number(process.argv[2] ?? 1);
const rows = await client.execute(
  `SELECT id, embed_url FROM streams
   WHERE playback_mode = 'embed' AND stale_at IS NULL AND embed_url IS NOT NULL`,
);

const byHost = new Map<string, Array<{ id: string; url: string }>>();
for (const row of rows.rows) {
  const url = String(row.embed_url);
  const host = hostOf(url);
  const bucket = byHost.get(host) ?? [];
  if (bucket.length < perHost) bucket.push({ id: String(row.id), url });
  byHost.set(host, bucket);
}

const results: Record<string, { ok: number; fail: number; sample?: string; mediaHost?: string }> = {};
for (const [host, entries] of byHost) {
  for (const entry of entries) {
    const result = results[host] ?? { ok: 0, fail: 0 };
    try {
      const media = await resolveFreshPlaybackMedia(entry.url);
      result.ok += 1;
      result.mediaHost = hostOf(media.mediaUrl);
    } catch (error) {
      result.fail += 1;
      if (!result.sample) result.sample = error instanceof Error ? error.message : String(error);
    }
    results[host] = result;
  }
}

console.log("Hasil resolver per host:");
console.table(results);
client.close();

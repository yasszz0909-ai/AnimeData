import { createClient } from "@libsql/client";

const client = createClient({ url: process.env.TURSO_DATABASE_URL! });

function hostOf(url: string | null): string {
  if (!url) return "(none)";
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return "(invalid)";
  }
}

const rows = await client.execute(
  `SELECT id, anime_id, episode_id, playback_mode, embed_url, media_url, media_type, stale_at
   FROM streams`,
);
const hosts = new Map<string, number>();
const modes = new Map<string, number>();
for (const row of rows.rows) {
  const mode = String(row.playback_mode);
  modes.set(mode, (modes.get(mode) ?? 0) + 1);
  const host = mode === "embed" ? hostOf(row.embed_url as string | null) : hostOf(row.media_url as string | null);
  hosts.set(`${mode}:${host}`, (hosts.get(`${mode}:${host}`) ?? 0) + 1);
}
console.log("Mode:", Object.fromEntries([...modes]));
console.log(
  "Top hosts:",
  Object.fromEntries([...hosts].sort((a, b) => b[1] - a[1]).slice(0, 25)),
);

const blogger = await client.execute(
  `SELECT s.id AS stream_id, a.slug, e.episode_key
   FROM streams s
   JOIN anime a ON a.id = s.anime_id
   JOIN episodes e ON e.id = s.episode_id
   WHERE s.playback_mode = 'embed' AND s.stale_at IS NULL
     AND s.embed_url LIKE '%blogger%'
   LIMIT 5`,
);
console.log("Blogger samples:", blogger.rows);

client.close();

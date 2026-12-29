import { createClient } from "@libsql/client";
const c = createClient({ url: process.env.TURSO_DATABASE_URL! });
// Find a direct stream that isn't stale/expired
const r = await c.execute({
  sql: `SELECT s.id, s.media_url, s.embed_url, s.playback_mode, s.stale_at, s.expires_at, a.slug, ep.number, ep.episode_key
        FROM streams s 
        JOIN anime a ON a.id=s.anime_id 
        JOIN episodes ep ON ep.id=s.episode_id
        WHERE s.playback_mode='direct' AND s.stale_at IS NULL AND s.expires_at > ?
        ORDER BY RANDOM() LIMIT 3`,
  args: [Date.now()],
});
for (const row of r.rows) {
  console.log(JSON.stringify(row, null, 2));
}

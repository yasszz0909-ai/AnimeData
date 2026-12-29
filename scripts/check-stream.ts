import { createClient } from "@libsql/client";
const c = createClient({ url: process.env.TURSO_DATABASE_URL! });
const r = await c.execute({
  sql: `SELECT s.id, s.episode_id, s.anime_id, s.media_url, s.embed_url, 
        s.playback_mode, s.stale_at, s.expires_at, a.slug
        FROM streams s LEFT JOIN anime a ON a.id=s.anime_id
        WHERE s.id=?`,
  args: [process.argv[2] || "jx746542svjw652wew0m520s0n8mz91j"],
});
console.log(JSON.stringify(r.rows[0], null, 2));

import { createClient } from "@libsql/client";
const c = createClient({ url: process.env.TURSO_DATABASE_URL! });

// Stream distribution
const dist = await c.execute(`SELECT playback_mode, COUNT(*) as cnt FROM streams GROUP BY playback_mode`);
console.log("Playback mode distribution:", JSON.stringify(dist.rows));

// Streams with actual media_url
const hasMedia = await c.execute(`SELECT COUNT(*) as cnt FROM streams WHERE media_url IS NOT NULL AND media_url != ''`);
console.log("Streams with media_url:", JSON.stringify(hasMedia.rows));

// Stale vs active
const stale = await c.execute(`SELECT stale_at IS NULL as active, COUNT(*) as cnt FROM streams GROUP BY stale_at IS NULL`);
console.log("Stale vs active:", JSON.stringify(stale.rows));

// Check one random stream for details
const r = await c.execute({
  sql: `SELECT s.id, substr(s.media_url,1,80), substr(s.embed_url,1,40), s.playback_mode, s.stale_at, s.expires_at
        FROM streams s LIMIT 3`,
});
for (const row of r.rows) console.log(JSON.stringify(row, null, 2));

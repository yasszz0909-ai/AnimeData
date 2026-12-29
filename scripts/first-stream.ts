import { createAnimeHubTursoClient } from "../src/lib/animehub/turso/client";

const client = createAnimeHubTursoClient();
const res = await client.execute(
  `SELECT s.id, s.playback_mode, s.media_type, a.slug
   FROM streams s JOIN anime a ON a.id = s.anime_id
   WHERE s.stale_at IS NULL AND a.publication_status = 'PLAYABLE'
   ORDER BY s.verified_at DESC LIMIT 1`
);
const row = res.rows[0];
if (row) console.log(row.id, row.playback_mode, row.media_type, row.slug);
client.close();

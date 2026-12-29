import { createAnimeHubTursoClient } from "../src/lib/animehub/turso/client";

const client = createAnimeHubTursoClient();

const rows = await client.execute({
  sql: `SELECT id, source_key, status, payload FROM jobs
        WHERE type='detail' AND payload LIKE ? LIMIT 10`,
  args: ["%2892%shy%"],
});
console.log(`job detail kuramanime untuk Shy: ${rows.rows.length}`);
for (const r of rows.rows) {
  console.log(String(r.id), r.source_key, r.status, String(r.payload).slice(0, 160));
}

const src = await client.execute({
  sql: `SELECT s.source_key, s.source_anime_key, s.source_url, s.total_episodes, s.last_fetched_at
        FROM anime_sources s JOIN anime a ON a.id = s.anime_id
        WHERE a.slug = 'shy-2nd-season'`,
});
for (const r of src.rows) {
  console.log(`${r.source_key} | ${r.source_anime_key} | eps=${r.total_episodes} | fetched=${r.last_fetched_at}`);
}

client.close();

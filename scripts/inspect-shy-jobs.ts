import { createAnimeHubTursoClient } from "../src/lib/animehub/turso/client";

const client = createAnimeHubTursoClient();

const anime = (await client.execute("SELECT id FROM anime WHERE slug = 'shy-2nd-season'")).rows[0];
const animeId = String(anime.id);
const eps = await client.execute({
  sql: "SELECT id, episode_key FROM episodes WHERE anime_id = ? ORDER BY number",
  args: [animeId],
});
console.log("animeId", animeId);
console.log("episode ids", eps.rows.map((r) => `${r.episode_key}=${r.id}`));

const jobs = await client.execute({
  sql: `SELECT id, source_key, status, attempts, payload, last_error
        FROM jobs WHERE type = 'verify' AND payload LIKE ? LIMIT 20`,
  args: [`%${animeId}%`],
});
console.log("jobs by animeId:", jobs.rows.length);
console.table(
  jobs.rows.slice(0, 12).map((r) => ({
    id: String(r.id).slice(0, 12),
    source: r.source_key,
    status: r.status,
    attempts: r.attempts,
    payload: String(r.payload).slice(0, 160),
    err: String(r.last_error ?? "").slice(0, 40),
  })),
);

client.close();

import { createAnimeHubTursoClient } from "../src/lib/animehub/turso/client";

const slug = process.argv[2];
const sourceFilter = process.argv[3]?.trim().toLowerCase() || null;
if (!slug) throw new Error("Pemakaian: npx tsx scripts/requeue-verify-for-slug.ts <slug> [source]");

const client = createAnimeHubTursoClient();

const animeRows = await client.execute({
  sql: "SELECT id, slug, title FROM anime WHERE slug = ?",
  args: [slug],
});
const anime = animeRows.rows[0];
if (!anime) throw new Error(`Anime tidak ditemukan: ${slug}`);
const animeId = String(anime.id);

const episodes = await client.execute({
  sql: "SELECT id, episode_key, number, status FROM episodes WHERE anime_id = ? ORDER BY number",
  args: [animeId],
});
console.log(`${anime.title} (${animeId}) punya ${episodes.rows.length} episode`);

let requeued = 0;
for (const episode of episodes.rows) {
  if (String(episode.status) === "VERIFIED") continue;
  const episodeId = String(episode.id);

  const jobs = await client.execute({
    sql: `SELECT id, source_key, status, attempts FROM jobs
          WHERE type = 'verify' AND payload LIKE ?`,
    args: [`%${episodeId}%`],
  });

  for (const job of jobs.rows) {
    if (sourceFilter && String(job.source_key).toLowerCase() !== sourceFilter) continue;
    if (String(job.status) === "QUEUED" || String(job.status) === "RUNNING") continue;

    const now = Date.now();
    await client.execute({
      sql: `UPDATE jobs SET status = 'QUEUED', attempts = 0, next_run_at = ?, updated_at = ?
            WHERE id = ?`,
      args: [now, now, String(job.id)],
    });
    requeued += 1;
    console.log(`requeue ${job.source_key} ${episode.episode_key} (${job.status}, attempts ${job.attempts})`);
  }
}

console.log(`Total job di-requeue: ${requeued}`);
client.close();

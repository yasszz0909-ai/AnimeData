import { createAnimeHubTursoClient } from "../src/lib/animehub/turso/client";

const slug = process.argv[2]?.trim();
if (!slug) {
  throw new Error("Pemakaian: npx tsx scripts/report-repair.ts <slug>");
}

const client = createAnimeHubTursoClient();

const animeRows = await client.execute({
  sql: "SELECT id, slug, title FROM anime WHERE slug = ?",
  args: [slug],
});
const anime = animeRows.rows[0];
if (!anime) {
  console.error(`Anime tidak ditemukan: ${slug}`);
  client.close();
  process.exit(2);
}

const animeId = String(anime.id);
console.log(`Laporan tautan rusak: ${String(anime.title)} (${slug})`);

const episodes = await client.execute({
  sql: "SELECT id, episode_key, status FROM episodes WHERE anime_id = ? ORDER BY number",
  args: [animeId],
});
console.log(`Episode: ${episodes.rows.length}`);

const now = Date.now();
let requeued = 0;
let skippedRunning = 0;

for (const episode of episodes.rows) {
  const jobs = await client.execute({
    sql: "SELECT id, status FROM jobs WHERE type = 'verify' AND payload LIKE ?",
    args: [`%${String(episode.id)}%`],
  });
  for (const job of jobs.rows) {
    if (String(job.status) === "RUNNING") {
      skippedRunning += 1;
      continue;
    }
    await client.execute({
      sql: "UPDATE jobs SET status = 'QUEUED', attempts = 0, next_run_at = ?, updated_at = ? WHERE id = ?",
      args: [now, now, String(job.id)],
    });
    requeued += 1;
  }
}

console.log(`Verify diantrekan ulang: ${requeued} (dilewati RUNNING: ${skippedRunning})`);
client.close();

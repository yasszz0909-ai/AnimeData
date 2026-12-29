import { createClient } from "@libsql/client";

const client = createClient({ url: process.env.TURSO_DATABASE_URL! });

async function q(sql: string, args: (string | number | null)[] = []) {
  const r = await client.execute({ sql, args });
  return r.rows;
}

console.log("== Publikasi ==");
console.table(await q(
  `SELECT publication_status, COUNT(*) AS n FROM anime GROUP BY publication_status ORDER BY n DESC`,
));

console.log("\n== Status episode ==");
console.table(await q(
  `SELECT status, COUNT(*) AS n FROM episodes GROUP BY status ORDER BY n DESC`,
));

console.log("\n== Tiket jobs ==");
console.table(await q(
  `SELECT status, type, COUNT(*) AS n FROM jobs GROUP BY status, type ORDER BY n DESC`,
));

console.log("\n== Top error verifikasi (5) ==");
console.table(await q(
  `SELECT source_key, substr(last_error, 1, 60) AS err, COUNT(*) AS n
   FROM jobs WHERE status IN ('FAILED','RETRY') AND type='verify'
   GROUP BY source_key, err ORDER BY n DESC LIMIT 5`,
));

console.log("\n== Judul publik parsial (top 10) ==");
console.table(await q(
  `SELECT slug, title, total_episodes AS total, verified_episode_count AS verified
   FROM anime
   WHERE publication_status='PLAYABLE' AND verified_episode_count > 0
     AND total_episodes IS NOT NULL AND verified_episode_count < total_episodes
   ORDER BY total_episodes DESC LIMIT 10`,
));

console.log("\n== Shy 2nd Season ==");
const shy = await q(`SELECT id, slug, title, total_episodes, verified_episode_count, publication_status FROM anime WHERE slug='shy-2nd-season'`);
console.table(shy);
if (shy[0]) {
  const id = String(shy[0].id);
  console.table(await q(
    `SELECT episode_key, number, status, last_error FROM episodes WHERE anime_id=? ORDER BY number`, [id]));
  console.table(await q(
    `SELECT type, status, attempts, next_run_at, substr(last_error,1,50) AS err FROM jobs WHERE payload LIKE ? LIMIT 20`, [`%${id}%`]));
}

console.log("\n== Anime sources per judul Shy ==");
console.table(await q(
  `SELECT a.slug, s.source_key, s.source_anime_key, s.total_episodes
   FROM anime_sources s JOIN anime a ON a.id=s.anime_id
   WHERE a.slug='shy-2nd-season'`,
));

client.close();

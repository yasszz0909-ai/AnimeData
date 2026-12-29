import { createAnimeHubTursoClient } from "../src/lib/animehub/turso/client";

const client = createAnimeHubTursoClient();
const now = Date.now();
const res = await client.execute({
  sql: `SELECT type,
               SUM(CASE WHEN status='QUEUED' AND next_run_at <= ? THEN 1 ELSE 0 END) AS ready,
               SUM(CASE WHEN status='QUEUED' AND next_run_at > ? THEN 1 ELSE 0 END) AS delayed,
               MIN(CASE WHEN status='QUEUED' AND next_run_at > ? THEN next_run_at END) AS next_eta,
               SUM(CASE WHEN status='RUNNING' THEN 1 ELSE 0 END) AS running
        FROM jobs GROUP BY type`,
  args: [now, now, now],
});
for (const r of res.rows) {
  const eta = r.next_eta ? new Date(Number(r.next_eta)).toISOString() : "-";
  console.log(`${r.type}: ready=${r.ready} delayed=${r.delayed} running=${r.running} next_eta=${eta}`);
}

const fails = await client.execute({
  sql: `SELECT type, COUNT(*) n, SUM(attempts) att FROM jobs
        WHERE status='QUEUED' AND next_run_at > ? GROUP BY type`,
  args: [now],
});
for (const r of fails.rows) console.log(`delayed ${r.type}: n=${r.n} total_attempts=${r.att}`);
client.close();

/**
 * Nilai ulang judul yang diblokir content_policy.
 *
 * Sebelum 2 Jan 2027 adapter Otakudesu mengambil genre dari SEMUA tautan
 * /genres/ di halaman (termasuk widget "judul lain"), sehingga judul normal
 * seperti "Anne Shirley" mendapat genre "Erotica" dan diblokir. Policy tidak
 * perlu dicabut manual: cukup antre ulang job `detail` — setelah genre yang
 * benar terbaca, jalur normal akan mengosongkan content_policy sendiri.
 *
 * Pemakaian:
 *   npx tsx scripts/repair-blocked-policy.ts            # dry-run
 *   npx tsx scripts/repair-blocked-policy.ts --apply
 */
import { createAnimeHubTursoClient } from "../src/lib/animehub/turso/client";

const apply = process.argv.includes("--apply");
const client = createAnimeHubTursoClient();
const now = Date.now();

const blocked = await client.execute({
  sql: `SELECT a.id, a.title, a.genres, s.source_key, s.source_anime_key
          FROM anime a
          JOIN anime_sources s ON s.anime_id = a.id
         WHERE a.content_policy = 'blocked'
           AND s.source_key IN ('otakudesu', 'samehadaku', 'oploverz', 'kuronime', 'kuramanime')`,
  args: [],
});

console.log(
  JSON.stringify(
    {
      dryRun: !apply,
      blockedRows: blocked.rows.length,
      bySource: Object.entries(
        blocked.rows.reduce<Record<string, number>>((acc, row) => {
          const key = String(row.source_key);
          acc[key] = (acc[key] ?? 0) + 1;
          return acc;
        }, {}),
      ),
    },
    null,
    2,
  ),
);

if (apply && blocked.rows.length > 0) {
  let queued = 0;
  for (const row of blocked.rows) {
    const dedupe = `detail:${String(row.source_key)}:${String(row.source_anime_key)}`;
    const res = await client.execute({
      sql: `UPDATE jobs
               SET status = 'QUEUED', attempts = 0, next_run_at = ?,
                   lease_owner = NULL, lease_until = NULL, last_error = NULL,
                   updated_at = ?
             WHERE type = 'detail' AND dedupe_key = ? AND status <> 'RUNNING'`,
      args: [now, now, dedupe],
    });
    queued += Number(res.rowsAffected ?? 0);
  }
  console.log(JSON.stringify({ requeuedDetailJobs: queued }));
}

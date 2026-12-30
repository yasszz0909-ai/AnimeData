/**
 * Pangkas job verify yang tidak perlu lagi.
 *
 * Aturan publikasi: satu episode terverifikasi sudah cukup membuat judul
 * PLAYABLE. Job verify untuk episode lain di judul yang sama hanya membebani
 * antrean (puluhan ribu), jadi ditandai DONE sebelum worker berjalan.
 *
 * Job yang dibuat oleh `refresh-expired-streams.ts` memakai dedupe key
 * berbeda (`verify:refresh:...`), sehingga tetap ikut diproses.
 *
 * Usage:
 *   npx tsx scripts/prune-verify-jobs.ts          # hitung saja
 *   npx tsx scripts/prune-verify-jobs.ts --apply  # tandai DONE
 *
 * Env:
 *   PRUNE_LIMIT  batas job yang ditandai per run (default 20000)
 */
import { createAnimeHubTursoClient } from "../src/lib/animehub/turso/client";

const apply = process.argv.includes("--apply");
const limit = Math.max(1, Number(process.env.PRUNE_LIMIT ?? 20000));

const SELECT_CANDIDATES = `FROM jobs j
  WHERE j.type = 'verify'
    AND j.status = 'QUEUED'
    AND j.dedupe_key NOT LIKE 'verify:refresh:%'
    AND EXISTS (
      SELECT 1 FROM episodes e
      WHERE e.anime_id = json_extract(j.payload, '$.animeId')
        AND e.status = 'VERIFIED'
    )`;

const client = createAnimeHubTursoClient();
const now = Date.now();

try {
  const countResult = await client.execute({
    sql: `SELECT COUNT(*) AS n ${SELECT_CANDIDATES}`,
  });
  const candidates = Number(countResult.rows[0]?.n ?? 0);

  console.log(
    JSON.stringify({
      mode: apply ? "apply" : "dry-run",
      candidates,
      limit,
    }),
  );

  if (!apply) {
    console.log("Dry run. Tambahkan --apply untuk menandai job.");
  } else if (candidates > 0) {
    const update = await client.execute({
      sql: `UPDATE jobs SET
              status = 'DONE',
              updated_at = ?,
              last_error = 'dipangkas: judul sudah punya episode terverifikasi'
            WHERE id IN (
              SELECT j.id ${SELECT_CANDIDATES} LIMIT ?
            )`,
      args: [now, limit],
    });
    console.log(JSON.stringify({ updated: Number(update.rowsAffected ?? 0) }));
  }
} finally {
  client.close();
}

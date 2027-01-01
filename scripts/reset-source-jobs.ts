/**
 * Reset antrean job untuk satu sumber setelah situs sumber berganti tema
 * atau domain (mis. otakudesu.host/anime/<slug> -> otakudesu.or.at/series/<slug>).
 *
 * Tanpa reset, job `discover` lama sudah berstatus DONE dan tidak akan pernah
 * mengambil daftar baru, sedangkan job `detail` memakai slug tema lama.
 *
 * Pemakaian:
 *   npx tsx scripts/reset-source-jobs.ts --source=otakudesu            # dry-run
 *   npx tsx scripts/reset-source-jobs.ts --source=otakudesu --apply    # jalankan
 *
 * Env: RESET_SOURCE (bila tidak lewat argumen)
 */
import { createAnimeHubTursoClient } from "../src/lib/animehub/turso/client";

const argValue = (name: string): string | null => {
  const withEquals = process.argv.find((arg) => arg.startsWith(`--${name}=`));
  if (withEquals) return withEquals.slice(name.length + 3);
  return null;
};

const source =
  (argValue("source") ?? process.env.RESET_SOURCE ?? "").trim().toLowerCase();
const apply = process.argv.includes("--apply");

if (!source) {
  console.error("Sumber wajib: --source=<kunci sumber>");
  process.exit(1);
}

const client = createAnimeHubTursoClient();

const summary = await client.execute({
  sql: `SELECT type, status, COUNT(*) AS n
      FROM jobs
      WHERE source_key = ? AND status <> 'RUNNING'
      GROUP BY type, status
      ORDER BY type, status`,
  args: [source],
});

const rows = summary.rows.map((row) => ({
  type: String(row.type),
  status: String(row.status),
  n: Number(row.n),
}));

const total = rows.reduce((sum, row) => sum + row.n, 0);
console.log(
  JSON.stringify({ dryRun: !apply, source, total, rows }, null, 2)
);

if (apply && total > 0) {
  const result = await client.execute({
    sql: "DELETE FROM jobs WHERE source_key = ? AND status <> 'RUNNING'",
    args: [source],
  });
  console.log(
    JSON.stringify({ source, deleted: Number(result.rowsAffected ?? 0) })
  );
  console.log(
    "Job discovery halaman 1 akan dibuat lagi oleh worker pada run berikutnya."
  );
}

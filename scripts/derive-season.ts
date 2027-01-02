/**
 * Isi kolom `season` (WINTER/SPRING/SUMMER/FALL) untuk katalog publik yang
 * masih kosong, berdasarkan tanggal tayang pertama (anime.first_aired_at).
 *
 * Tidak memakai jaringan sama sekali; cukup dijalankan di akhir kolektor
 * setelah metadata dari sumber luar masuk.
 *
 * Pemakaian: npx tsx scripts/derive-season.ts [--dry-run]
 */
import { createAnimeHubTursoClient } from "../src/lib/animehub/turso/client";
import { ensureTursoSchema } from "../src/lib/animehub/turso/schema";

const dryRun = process.argv.includes("--dry-run");

function seasonFor(epochMs: number): string {
  const month = new Date(epochMs).getUTCMonth() + 1;
  if (month <= 3) return "WINTER";
  if (month <= 6) return "SPRING";
  if (month <= 9) return "SUMMER";
  return "FALL";
}

const client = createAnimeHubTursoClient();
await ensureTursoSchema(client);

const result = await client.execute({
  sql: `SELECT id, first_aired_at, year FROM anime
        WHERE publication_status IN ('PLAYABLE', 'COMING_SOON')
          AND (TRIM(COALESCE(season, '')) = '' OR year IS NULL)
          AND first_aired_at IS NOT NULL`,
});
const rows = result.rows as unknown as Array<{
  id: string;
  first_aired_at: number;
  year: number | null;
}>;
console.log(`kandidat: ${rows.length}`);

let filled = 0;
let filledYear = 0;
for (const row of rows) {
  const epoch = Number(row.first_aired_at);
  if (!Number.isFinite(epoch) || epoch <= 0) continue;
  // Nilai bisa tersimpan dalam detik atau milidetik.
  const epochMs = epoch < 1e12 ? epoch * 1000 : epoch;
  const season = seasonFor(epochMs);
  const year = new Date(epochMs).getUTCFullYear();
  if (dryRun) {
    filled += 1;
    continue;
  }
  await client.execute({
    sql: `UPDATE anime
          SET season = CASE WHEN TRIM(COALESCE(season, '')) = '' THEN ? ELSE season END,
              year = COALESCE(year, ?)
          WHERE id = ?`,
    args: [season, row.year === null ? year : null, row.id],
  });
  filled += 1;
  if (row.year === null) filledYear += 1;
}

// --- airing_day untuk judul yang sedang berjalan ---------------------------
// Rilis mingguan biasanya jatuh pada hari yang sama dengan tanggal tayang
// pertama, jadi ini tebakan terbaik yang tersedia tanpa panggilan jaringan.
const ongoing = await client.execute({
  sql: `SELECT id, first_aired_at FROM anime
        WHERE source_status = 'ONGOING'
          AND airing_day IS NULL
          AND first_aired_at IS NOT NULL`,
});
const ongoingRows = ongoing.rows as unknown as Array<{
  id: string;
  first_aired_at: number;
}>;
let filledDay = 0;
for (const row of ongoingRows) {
  const epoch = Number(row.first_aired_at);
  if (!Number.isFinite(epoch) || epoch <= 0) continue;
  const epochMs = epoch < 1e12 ? epoch * 1000 : epoch;
  // 0 = Senin ... 6 = Minggu (sama dengan cara sync-schedule menyimpannya).
  const airingDay = (new Date(epochMs).getUTCDay() + 6) % 7;
  if (!dryRun) {
    await client.execute({
      sql: `UPDATE anime SET airing_day = ? WHERE id = ? AND airing_day IS NULL`,
      args: [airingDay, row.id],
    });
  }
  filledDay += 1;
}

console.log(
  JSON.stringify({
    dryRun,
    candidates: rows.length,
    filled,
    filledYear,
    airingDayCandidates: ongoingRows.length,
    filledDay,
  })
);
client.close();

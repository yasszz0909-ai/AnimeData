/**
 * Rapikan kolom `season`: hanya WINTER/SPRING/SUMMER/FALL yang sah.
 *
 * Nilai lain (mis. "Fall", "Autumn", "winter 2026", atau sampah) dinormalkan
 * atau dikosongkan supaya filter musim tidak pernah kosong palsu (D4).
 *
 * Pemakaian: npx tsx scripts/normalize-season.ts [--dry-run]
 */
import { createAnimeHubTursoClient } from "../src/lib/animehub/turso/client";
import { ensureTursoSchema } from "../src/lib/animehub/turso/schema";

const dryRun = process.argv.includes("--dry-run");

const ALIASES: Record<string, string> = {
  winter: "WINTER",
  spring: "SPRING",
  summer: "SUMMER",
  fall: "FALL",
  autumn: "FALL",
};

export function normalizeSeason(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const first = value.trim().toLowerCase().split(/[^a-z]+/).filter(Boolean)[0] ?? "";
  return ALIASES[first] ?? null;
}

if (process.argv[1]?.endsWith("normalize-season.ts")) {
  const client = createAnimeHubTursoClient();
  await ensureTursoSchema(client);

  const result = await client.execute(
    "SELECT id, season FROM anime WHERE season IS NOT NULL AND TRIM(season) <> ''"
  );
  const rows = result.rows as unknown as Array<{ id: string; season: string }>;

  let inspected = 0;
  let fixed = 0;
  let cleared = 0;

  for (const row of rows) {
    inspected += 1;
    const current = row.season.trim();
    const normalized = normalizeSeason(current);
    if (normalized === current) continue;
    if (!normalized) cleared += 1;
    else fixed += 1;
    if (!dryRun) {
      await client.execute({
        sql: "UPDATE anime SET season = ? WHERE id = ?",
        args: [normalized, row.id],
      });
    }
  }

  console.log(JSON.stringify({ dryRun, inspected, fixed, cleared }));
  client.close();
}

/**
 * Rapikan nama studio supaya filter & halaman studio tidak pecah karena
 * variasi huruf besar/kecil ("bones", "BONES", "Bones") atau spasi ganda.
 *
 * Pemakaian: npx tsx scripts/normalize-studio.ts [--dry-run]
 */
import { createAnimeHubTursoClient } from "../src/lib/animehub/turso/client";
import { ensureTursoSchema } from "../src/lib/animehub/turso/schema";

const dryRun = process.argv.includes("--dry-run");

/** Nama resmi studio yang ejaannya tidak boleh ditebak dari aturan huruf. */
const CANONICAL = new Map<string, string>();
for (const name of [
  "MAPPA",
  "ufotable",
  "A-1 Pictures",
  "Wit Studio",
  "Production I.G",
  "Kyoto Animation",
  "J.C.Staff",
  "Madhouse",
  "Bones",
  "Sunrise",
  "Toei Animation",
  "TMS Entertainment",
  "Studio Ghibli",
  "CloverWorks",
  "Studio Pierrot",
  "Trigger",
  "Shaft",
  "White Fox",
  "David Production",
  "Silver Link",
  "Doga Kobo",
  "AIC",
  "Gainax",
  "Xebec",
  "Satelight",
  "8bit",
  "Lerche",
  "Brain's Base",
  "Studio Deen",
  "OLM",
  "Tatsunoko Production",
  "KADOKAWA",
  "Aniplex",
  "Shaft",
  "Science SARU",
  "Studio Bind",
  "Nippon Animation",
  "Geno Studio",
  "Passione",
  "Feel",
  "TNK",
  "Artland",
  "Comix Wave Films",
]) {
  CANONICAL.set(name.toLowerCase(), name);
}

const SMALL_WORDS = new Set(["of", "the", "and", "no", "to", "in", "on", "a", "x"]);

function titleCase(value: string): string {
  return value
    .split(" ")
    .map((word, index) => {
      if (!word) return word;
      if (index > 0 && SMALL_WORDS.has(word.toLowerCase())) return word.toLowerCase();
      return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
    })
    .join(" ");
}

export function normalizeStudio(value: unknown): string {
  if (typeof value !== "string") return "";
  const collapsed = value.replace(/\s+/g, " ").trim();
  if (!collapsed) return "";
  const canonical = CANONICAL.get(collapsed.toLowerCase());
  if (canonical) return canonical;
  const isAllLower = collapsed === collapsed.toLowerCase();
  const isAllUpper = collapsed === collapsed.toUpperCase();
  if (!isAllLower && !isAllUpper) return collapsed;
  return titleCase(collapsed);
}

if (process.argv[1]?.endsWith("normalize-studio.ts")) {
  const client = createAnimeHubTursoClient();
  await ensureTursoSchema(client);

  const result = await client.execute(
    "SELECT id, studio FROM anime WHERE studio IS NOT NULL AND TRIM(studio) <> ''",
  );
  const rows = result.rows as unknown as Array<{ id: string; studio: string }>;

  let inspected = 0;
  let changed = 0;

  for (const row of rows) {
    inspected += 1;
    const after = normalizeStudio(row.studio);
    if (!after || after === row.studio) continue;
    changed += 1;
    if (!dryRun) {
      await client.execute({
        sql: "UPDATE anime SET studio = ? WHERE id = ?",
        args: [after, row.id],
      });
    }
  }

  console.log(JSON.stringify({ dryRun, inspected, changed }));
  client.close();
}

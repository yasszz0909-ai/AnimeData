/**
 * Bersihkan kolom `genres` seluruh baris anime.
 *
 * Masalah yang ditangani (lihat Rencana Besar v4 D1):
 *  - nilai rusak/berantakan seperti `["Action,"]` atau `"Action, Action"`
 *  - duplikat yang beda huruf besar/kecil
 *  - spasi, tanda kutip, titik koma di ujung genre
 *
 * Tidak memakai jaringan. Pemakaian:
 *   npx tsx scripts/normalize-genres.ts [--dry-run]
 */
import { createAnimeHubTursoClient } from "../src/lib/animehub/turso/client";
import { ensureTursoSchema } from "../src/lib/animehub/turso/schema";

const dryRun = process.argv.includes("--dry-run");

const CANONICAL = new Map<string, string>();
for (const name of [
  "Action",
  "Adventure",
  "Comedy",
  "Drama",
  "Fantasy",
  "Horror",
  "Mystery",
  "Romance",
  "Sci-Fi",
  "Slice of Life",
  "Sports",
  "Supernatural",
  "Thriller",
  "Music",
  "Mecha",
  "School",
  "Shounen",
  "Shoujo",
  "Seinen",
  "Josei",
  "Isekai",
  "Harem",
  "Ecchi",
  "Military",
  "Historical",
  "Psychological",
  "Vampire",
  "Demons",
  "Magic",
  "Martial Arts",
  "Post-Apocalyptic",
  "Reincarnation",
  "Game",
  "Space",
  "Super Power",
  "Police",
  "Detective",
  "Cooking",
  "Idol",
  "Kids",
  "Parody",
  "Samurai",
  "Yaoi",
  "Yuri",
  "Slice of Life",
]) {
  CANONICAL.set(name.toLowerCase(), name);
}

function cleanGenre(value: string): string {
  const cleaned = value
    .replace(/^[\s"'[\]();]+/, "")
    .replace(/[\s"'],;.]+$/, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "";
  return CANONICAL.get(cleaned.toLowerCase()) ?? cleaned;
}

function parseGenreList(value: unknown): string[] {
  if (typeof value !== "string" || !value.trim()) return [];
  const trimmed = value.trim();
  if (trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (Array.isArray(parsed)) {
        return parsed.filter((item): item is string => typeof item === "string");
      }
    } catch {
      // jatuh ke pemisahan koma di bawah
    }
  }
  return trimmed.split(",");
}

export function normalizeGenreList(value: unknown): string[] {
  const seen = new Set<string>();
  const output: string[] = [];
  for (const raw of parseGenreList(value)) {
    const genre = cleanGenre(raw);
    if (!genre) continue;
    const key = genre.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    output.push(genre);
  }
  return output;
}

if (process.argv[1]?.endsWith("normalize-genres.ts")) {
  const client = createAnimeHubTursoClient();
  await ensureTursoSchema(client);

  const result = await client.execute(
    "SELECT id, genres FROM anime WHERE genres IS NOT NULL AND TRIM(genres) <> ''"
  );
  const rows = result.rows as unknown as Array<{ id: string; genres: string }>;

  let inspected = 0;
  let changed = 0;
  let removed = 0;

  for (const row of rows) {
    inspected += 1;
    const before = parseGenreList(row.genres);
    const after = normalizeGenreList(row.genres);
    if (JSON.stringify(before) === JSON.stringify(after)) continue;
    changed += 1;
    removed += Math.max(0, before.length - after.length);
    if (!dryRun) {
      await client.execute({
        sql: "UPDATE anime SET genres = ? WHERE id = ?",
        args: [JSON.stringify(after), row.id],
      });
    }
  }

  console.log(JSON.stringify({ dryRun, inspected, changed, removed }));
  client.close();
}

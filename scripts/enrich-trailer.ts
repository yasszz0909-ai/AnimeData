/**
 * Ambil URL trailer (YouTube) dari AniList untuk anime yang belum punya.
 *
 * Target default: anime COMING_SOON dan ONGOING (yang tampil di katalog).
 * Flag:
 *   --all           semua anime publik (PLAYABLE + COMING_SOON) yang belum punya trailer
 *   --dry           hanya laporan, tidak menulis DB
 *   --limit N       batasi jumlah judul yang diproses (default 300)
 *
 * Usage:
 *   npx tsx scripts/enrich-trailer.ts
 *   npx tsx scripts/enrich-trailer.ts --dry --limit 10
 *
 * Env: TURSO_DATABASE_URL, TURSO_AUTH_TOKEN
 */
import { createAnimeHubTursoClient } from "../src/lib/animehub/turso/client";
import { ensureTursoSchema } from "../src/lib/animehub/turso/schema";

const ANILIST_URL = "https://graphql.anilist.co";
const DELAY_MS = 900;

const DRY = process.argv.includes("--dry");
const ALL = process.argv.includes("--all");
const LIMIT = (() => {
  const index = process.argv.indexOf("--limit");
  const parsed = index >= 0 ? Number(process.argv[index + 1]) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 300;
})();

const SEARCH_QUERY = `
query ($search: String) {
  Media(search: $search, type: ANIME) {
    id
    title { romaji english native }
    startDate { year }
    trailer { id site }
  }
}`;

interface TrailerResult {
  trailerUrl: string;
  startYear: number | null;
}

async function anilist<T>(query: string, variables: Record<string, unknown>): Promise<T | null> {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const response = await fetch(ANILIST_URL, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(45_000),
    });
    if (response.status === 429) {
      const wait = Number(response.headers.get("retry-after") ?? 20);
      await new Promise((resolve) => setTimeout(resolve, Math.max(5, wait) * 1000));
      continue;
    }
    if (!response.ok) return null;
    const payload = (await response.json()) as { data?: T };
    return payload.data ?? null;
  }
  return null;
}

async function searchTrailer(title: string): Promise<TrailerResult | null> {
  const data = await anilist<{
    Media: {
      startDate: { year: number | null } | null;
      trailer: { id: string | null; site: string | null } | null;
    } | null;
  }>(SEARCH_QUERY, { search: title });
  const trailer = data?.Media?.trailer;
  if (!trailer?.id || trailer.site?.toLowerCase() !== "youtube") return null;
  return {
    trailerUrl: `https://www.youtube.com/watch?v=${trailer.id}`,
    startYear: data?.Media?.startDate?.year ?? null,
  };
}

async function main(): Promise<void> {
  const client = createAnimeHubTursoClient();
  await ensureTursoSchema(client);

  const statuses = ALL ? "'PLAYABLE','COMING_SOON'" : "'COMING_SOON'";
  const ongoingClause = ALL
    ? ""
    : " AND (publication_status = 'COMING_SOON' OR source_status = 'ONGOING')";
  const result = await client.execute({
    sql: `SELECT id, title, title_alt, year FROM anime
           WHERE publication_status IN (${statuses})${ongoingClause}
             AND (trailer_url IS NULL OR trailer_url = '')
           ORDER BY publication_status = 'COMING_SOON' DESC, updated_at DESC
           LIMIT ?`,
    args: [LIMIT],
  });
  const rows = result.rows;
  console.log(`target trailer: ${rows.length}`);

  let found = 0;
  let updated = 0;
  for (const row of rows) {
    const title = String(row.title ?? "");
    if (!title) continue;
    const foundTrailer = await searchTrailer(title);
    if (foundTrailer) {
      const dbYear = row.year === null || row.year === undefined ? null : Number(row.year);
      const yearOk =
        !dbYear || !foundTrailer.startYear || Math.abs(dbYear - foundTrailer.startYear) <= 1;
      if (yearOk) {
        found += 1;
        if (!DRY) {
          await client.execute({
            sql: "UPDATE anime SET trailer_url = ? WHERE id = ?",
            args: [foundTrailer.trailerUrl, String(row.id)],
          });
          updated += 1;
        }
        console.log(`  ${title} -> ${foundTrailer.trailerUrl}`);
      }
    }
    await new Promise((resolve) => setTimeout(resolve, DELAY_MS));
  }
  client.close();
  console.log(`trailer ditemukan: ${found}, diperbarui: ${updated}${DRY ? " (dry-run)" : ""}`);
}

void main().catch((error) => {
  console.error(error);
  process.exit(1);
});

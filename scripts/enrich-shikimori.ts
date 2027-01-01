/**
 * Enrichment metadata lewat Shikimori (API publik gratis, tanpa login).
 *
 * Mengisi poster, tipe, tahun, musim (dari tanggal tayang), dan sinopsis.
 * Wajib memakai User-Agent aplikasi dan menghormati batas 5 req/detik,
 * 90 req/menit (lihat SHIKIMORI_DELAY_MS).
 *
 * Pemakaian:
 *   npx tsx scripts/enrich-shikimori.ts [--limit=100] [--dry-run]
 *
 * Env: SHIKIMORI_LIMIT (default 100), SHIKIMORI_DELAY_MS (default 800).
 */
import { createAnimeHubTursoClient } from "../src/lib/animehub/turso/client";
import { ensureTursoSchema } from "../src/lib/animehub/turso/schema";

type Row = {
  id: string;
  title: string;
  title_alt: string | null;
  poster_url: string | null;
  type: string | null;
  year: number | null;
  synopsis: string | null;
  season: string | null;
};

type ShikimoriAnime = {
  id?: number;
  name?: string | null;
  russian?: string | null;
  english?: string | null;
  japanese?: string | null;
  synonyms?: string[] | null;
  kind?: string | null;
  aired_on?: string | null;
  image?: { original?: string | null; preview?: string | null } | null;
};

const USER_AGENT =
  "AnimeHubEnricher/1.0 (https://github.com/yasszz0909-ai/AnimeData)";

const limitArg = process.argv.find((arg) => arg.startsWith("--limit="));
const limit = Math.max(
  1,
  Number(limitArg?.slice("--limit=".length) ?? process.env.SHIKIMORI_LIMIT ?? 100)
);
const delayMs = Math.max(300, Number(process.env.SHIKIMORI_DELAY_MS ?? 800));
const dryRun = process.argv.includes("--dry-run");

const NOISE = new Set([
  "sub", "indo", "indonesia", "subtitle", "dub", "jp", "bd", "batch",
  "the", "movie", "season", "part", "ova", "ona", "tv", "special",
]);

function norm(value: string): string {
  return value
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function tokens(value: string): string[] {
  return norm(value).split(/\s+/).filter((t) => t && !NOISE.has(t));
}

function titleScore(a: string, b: string): number {
  const ta = tokens(a);
  const tb = tokens(b);
  if (!ta.length || !tb.length) return 0;
  const setB = new Set(tb);
  let hit = 0;
  for (const t of ta) if (setB.has(t)) hit += 1;
  return hit / Math.max(ta.length, 1);
}

function mapType(value: string | null | undefined): string {
  switch ((value ?? "").trim().toLowerCase()) {
    case "tv":
      return "TV";
    case "movie":
      return "Movie";
    case "ova":
      return "OVA";
    case "ona":
      return "ONA";
    case "special":
      return "Special";
    case "music":
      return "Music";
    default:
      return "";
  }
}

function seasonFromDate(value: string | null | undefined): string {
  const date = (value ?? "").trim();
  const month = Number(date.slice(5, 7));
  if (!Number.isFinite(month) || month < 1 || month > 12) return "";
  if (month <= 3) return "WINTER";
  if (month <= 6) return "SPRING";
  if (month <= 9) return "SUMMER";
  return "FALL";
}

const HEADERS = {
  Accept: "application/json",
  "User-Agent": USER_AGENT,
};

async function fetchJson<T>(url: string): Promise<T | null> {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    let response: Response;
    try {
      response = await fetch(url, {
        headers: HEADERS,
        signal: AbortSignal.timeout(30_000),
      });
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 2000 * (attempt + 1)));
      continue;
    }
    if (response.status === 429) {
      await new Promise((resolve) => setTimeout(resolve, 10_000));
      continue;
    }
    if (!response.ok) return null;
    try {
      return (await response.json()) as T;
    } catch {
      return null;
    }
  }
  return null;
}

async function searchShikimori(search: string): Promise<ShikimoriAnime[]> {
  const list = await fetchJson<ShikimoriAnime[]>(
    `https://shikimori.one/api/animes?search=${encodeURIComponent(search)}&limit=5`
  );
  return Array.isArray(list) ? list : [];
}

async function fetchDescription(id: number): Promise<string> {
  const detail = await fetchJson<{ description?: string | null }>(
    `https://shikimori.one/api/animes/${id}`
  );
  const text = (detail?.description ?? "")
    .replace(/\[[^\]]+\]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return text.slice(0, 4000);
}

function pick(titles: string[], candidates: ShikimoriAnime[]): ShikimoriAnime | null {
  let best: ShikimoriAnime | null = null;
  let bestScore = 0;
  for (const candidate of candidates) {
    const names = [
      candidate.name,
      candidate.english,
      candidate.japanese,
      candidate.russian,
      ...(candidate.synonyms ?? []),
    ].filter((name): name is string => Boolean(name));
    for (const name of names) {
      for (const wanted of titles) {
        const score = titleScore(wanted, name);
        if (score > bestScore) {
          bestScore = score;
          best = candidate;
        }
      }
    }
  }
  return bestScore >= 0.75 ? best : null;
}

const client = createAnimeHubTursoClient();
await ensureTursoSchema(client);
const result = await client.execute({
  sql: `SELECT id, title, title_alt, poster_url, type, year, synopsis, season
        FROM anime
        WHERE (
            publication_status IN ('PLAYABLE', 'COMING_SOON')
            AND (
              TRIM(COALESCE(season, '')) = ''
              OR TRIM(COALESCE(poster_url, '')) = ''
              OR TRIM(COALESCE(synopsis, '')) = ''
            )
          )
          OR (
            publication_status = 'HIDDEN'
            AND (
              TRIM(COALESCE(poster_url, '')) = ''
              OR TRIM(COALESCE(synopsis, '')) = ''
            )
          )
        ORDER BY CASE publication_status WHEN 'PLAYABLE' THEN 0 WHEN 'COMING_SOON' THEN 1 ELSE 2 END,
                 updated_at ASC
        LIMIT ?`,
  args: [limit],
});
const rows = result.rows as unknown as Row[];
console.log(`kandidat: ${rows.length}`);

let matched = 0;
let changed = 0;
let filledPoster = 0;
let filledType = 0;
let filledYear = 0;
let filledSynopsis = 0;
let filledSeason = 0;

for (const row of rows) {
  const titles = [row.title, row.title_alt].filter((name): name is string => Boolean(name));
  let found: ShikimoriAnime | null = null;
  try {
    found = pick(titles, await searchShikimori(row.title));
    if (!found && row.title_alt) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      found = pick(titles, await searchShikimori(row.title_alt));
    }
  } catch (error) {
    console.error(`gagal cari "${row.title}": ${(error as Error).message}`);
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    continue;
  }
  await new Promise((resolve) => setTimeout(resolve, delayMs));
  if (!found) continue;
  matched += 1;

  const poster =
    (row.poster_url ?? "").trim() ||
    found.image?.original ||
    found.image?.preview ||
    "";
  const type = (row.type ?? "").trim() || mapType(found.kind);
  const year =
    row.year ?? (Number((found.aired_on ?? "").slice(0, 4)) || null);
  const season = (row.season ?? "").trim() || seasonFromDate(found.aired_on);
  let synopsis = (row.synopsis ?? "").trim();
  if (!synopsis && found.id) {
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    synopsis = await fetchDescription(found.id);
  }

  const same =
    poster === (row.poster_url ?? "") &&
    type === (row.type ?? "") &&
    year === (row.year ?? null) &&
    synopsis === (row.synopsis ?? "") &&
    season === (row.season ?? "");
  if (same) continue;

  if (!dryRun) {
    await client.execute({
      sql: `UPDATE anime
            SET poster_url = CASE WHEN TRIM(COALESCE(poster_url, '')) = '' THEN ? ELSE poster_url END,
                type = CASE WHEN TRIM(COALESCE(type, '')) = '' THEN ? ELSE type END,
                year = COALESCE(year, ?),
                synopsis = CASE WHEN TRIM(COALESCE(synopsis, '')) = '' THEN ? ELSE synopsis END,
                season = CASE WHEN TRIM(COALESCE(season, '')) = '' THEN ? ELSE season END
            WHERE id = ?`,
      args: [poster, type, year, synopsis || null, season || null, row.id],
    });
  }
  changed += 1;
  if (!(row.poster_url ?? "").trim() && poster) filledPoster += 1;
  if (!(row.type ?? "").trim() && type) filledType += 1;
  if (row.year === null && year !== null) filledYear += 1;
  if (!(row.synopsis ?? "").trim() && synopsis) filledSynopsis += 1;
  if (!(row.season ?? "").trim() && season) filledSeason += 1;
}

console.log(
  JSON.stringify({
    dryRun,
    matched,
    changed,
    filledPoster,
    filledType,
    filledYear,
    filledSynopsis,
    filledSeason,
  })
);
client.close();

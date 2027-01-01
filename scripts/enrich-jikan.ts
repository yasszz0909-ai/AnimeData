/**
 * Enrichment metadata lewat Jikan (MyAnimeList, gratis tanpa API key).
 *
 * Pelengkap AniList: mengisi studio, musim, trailer, poster, tipe, tahun,
 * dan sinopsis yang masih kosong. Pencocokan judul ketat supaya tidak salah
 * tempel metadata.
 *
 * Pemakaian:
 *   npx tsx scripts/enrich-jikan.ts [--limit=200] [--dry-run]
 *
 * Env: JIKAN_LIMIT (default 200), JIKAN_DELAY_MS (default 1100).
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
  studio: string | null;
  season: string | null;
  trailer_url: string | null;
};

type JikanAnime = {
  title?: string | null;
  title_english?: string | null;
  title_japanese?: string | null;
  title_synonyms?: string[] | null;
  type?: string | null;
  year?: number | null;
  season?: string | null;
  synopsis?: string | null;
  images?: {
    webp?: { large_image_url?: string | null; image_url?: string | null } | null;
    jpg?: { large_image_url?: string | null; image_url?: string | null } | null;
  } | null;
  aired?: { prop?: { from?: { year?: number | null } | null } | null } | null;
  studios?: { name?: string | null }[] | null;
  trailer?: { youtube_id?: string | null; url?: string | null } | null;
};

const limitArg = process.argv.find((arg) => arg.startsWith("--limit="));
const limit = Math.max(
  1,
  Number(limitArg?.slice("--limit=".length) ?? process.env.JIKAN_LIMIT ?? 200)
);
const delayMs = Math.max(0, Number(process.env.JIKAN_DELAY_MS ?? 1100));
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

function cleanSynopsis(value: string | null | undefined): string {
  const text = (value ?? "").trim();
  if (!text) return "";
  return text.replace(/\s*\[Written by MAL Rewrite\]\s*$/i, "").trim().slice(0, 4000);
}

function mapType(value: string | null | undefined): string {
  switch ((value ?? "").trim().toUpperCase()) {
    case "TV":
      return "TV";
    case "MOVIE":
      return "Movie";
    case "OVA":
      return "OVA";
    case "ONA":
      return "ONA";
    case "SPECIAL":
      return "Special";
    case "MUSIC":
      return "Music";
    default:
      return "";
  }
}

function mapSeason(value: string | null | undefined): string {
  const season = (value ?? "").trim().toUpperCase();
  return ["WINTER", "SPRING", "SUMMER", "FALL"].includes(season) ? season : "";
}

async function fetchJikan(search: string): Promise<JikanAnime[]> {
  const url = `https://api.jikan.moe/v4/anime?q=${encodeURIComponent(search)}&limit=5&sfw=true`;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    let response: Response;
    try {
      response = await fetch(url, { headers: { Accept: "application/json" } });
    } catch (error) {
      await new Promise((resolve) => setTimeout(resolve, 2000 * (attempt + 1)));
      continue;
    }
    if (response.status === 429) {
      const wait = Number(response.headers.get("retry-after") ?? 3) * 1000;
      await new Promise((resolve) => setTimeout(resolve, Math.max(wait, 3000)));
      continue;
    }
    if (!response.ok) throw new Error(`Jikan HTTP ${response.status}`);
    const json = (await response.json()) as { data?: JikanAnime[] };
    return json.data ?? [];
  }
  return [];
}

function pick(titles: string[], candidates: JikanAnime[]): JikanAnime | null {
  let best: JikanAnime | null = null;
  let bestScore = 0;
  for (const candidate of candidates) {
    const names = [
      candidate.title,
      candidate.title_english,
      candidate.title_japanese,
      ...(candidate.title_synonyms ?? []),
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
  sql: `SELECT id, title, title_alt, poster_url, type, year, synopsis, studio, season, trailer_url
        FROM anime
        WHERE (
            publication_status IN ('PLAYABLE', 'COMING_SOON')
            AND (
              TRIM(COALESCE(studio, '')) = ''
              OR TRIM(COALESCE(season, '')) = ''
              OR TRIM(COALESCE(trailer_url, '')) = ''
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
let filledStudio = 0;
let filledSeason = 0;
let filledTrailer = 0;

for (const row of rows) {
  const titles = [row.title, row.title_alt].filter((name): name is string => Boolean(name));
  let found: JikanAnime | null = null;
  try {
    found = pick(titles, await fetchJikan(row.title));
    if (!found && row.title_alt) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      found = pick(titles, await fetchJikan(row.title_alt));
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
    found.images?.webp?.large_image_url ||
    found.images?.jpg?.large_image_url ||
    found.images?.webp?.image_url ||
    "";
  const type = (row.type ?? "").trim() || mapType(found.type);
  const year =
    row.year ?? found.year ?? found.aired?.prop?.from?.year ?? null;
  const synopsis = (row.synopsis ?? "").trim() || cleanSynopsis(found.synopsis);
  const studio =
    (row.studio ?? "").trim() ||
    (found.studios ?? [])
      .map((node) => (node?.name ?? "").trim())
      .filter(Boolean)[0] ||
    "";
  const season = (row.season ?? "").trim() || mapSeason(found.season);
  const trailer =
    (row.trailer_url ?? "").trim() ||
    found.trailer?.url ||
    (found.trailer?.youtube_id
      ? `https://www.youtube.com/watch?v=${found.trailer.youtube_id}`
      : "");

  const same =
    poster === (row.poster_url ?? "") &&
    type === (row.type ?? "") &&
    year === (row.year ?? null) &&
    synopsis === (row.synopsis ?? "") &&
    studio === (row.studio ?? "") &&
    season === (row.season ?? "") &&
    trailer === (row.trailer_url ?? "");
  if (same) continue;

  if (!dryRun) {
    await client.execute({
      sql: `UPDATE anime
            SET poster_url = CASE WHEN TRIM(COALESCE(poster_url, '')) = '' THEN ? ELSE poster_url END,
                type = CASE WHEN TRIM(COALESCE(type, '')) = '' THEN ? ELSE type END,
                year = COALESCE(year, ?),
                synopsis = CASE WHEN TRIM(COALESCE(synopsis, '')) = '' THEN ? ELSE synopsis END,
                studio = CASE WHEN TRIM(COALESCE(studio, '')) = '' THEN ? ELSE studio END,
                season = CASE WHEN TRIM(COALESCE(season, '')) = '' THEN ? ELSE season END,
                trailer_url = CASE WHEN TRIM(COALESCE(trailer_url, '')) = '' THEN ? ELSE trailer_url END
            WHERE id = ?`,
      args: [
        poster,
        type,
        year,
        synopsis || null,
        studio || null,
        season || null,
        trailer || null,
        row.id,
      ],
    });
  }
  changed += 1;
  if (!(row.poster_url ?? "").trim() && poster) filledPoster += 1;
  if (!(row.type ?? "").trim() && type) filledType += 1;
  if (row.year === null && year !== null) filledYear += 1;
  if (!(row.synopsis ?? "").trim() && synopsis) filledSynopsis += 1;
  if (!(row.studio ?? "").trim() && studio) filledStudio += 1;
  if (!(row.season ?? "").trim() && season) filledSeason += 1;
  if (!(row.trailer_url ?? "").trim() && trailer) filledTrailer += 1;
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
    filledStudio,
    filledSeason,
    filledTrailer,
  })
);
client.close();

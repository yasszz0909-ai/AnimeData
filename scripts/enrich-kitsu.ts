/**
 * Enrichment metadata lewat Kitsu (API publik gratis, tanpa API key).
 *
 * Pelengkap AniList & Jikan: mengisi poster, tipe, tahun, sinopsis, trailer
 * (YouTube), dan musim (diturunkan dari tanggal tayang) yang masih kosong.
 *
 * Pemakaian:
 *   npx tsx scripts/enrich-kitsu.ts [--limit=150] [--dry-run]
 *
 * Env: KITSU_LIMIT (default 150), KITSU_DELAY_MS (default 900).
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

type KitsuAnime = {
  attributes?: {
    canonicalTitle?: string | null;
    titles?: Record<string, string | null> | null;
    synopsis?: string | null;
    subtype?: string | null;
    startDate?: string | null;
    posterImage?: { large?: string | null; medium?: string | null; original?: string | null } | null;
    youtubeVideoId?: string | null;
  } | null;
};

const limitArg = process.argv.find((arg) => arg.startsWith("--limit="));
const limit = Math.max(
  1,
  Number(limitArg?.slice("--limit=".length) ?? process.env.KITSU_LIMIT ?? 150)
);
const delayMs = Math.max(0, Number(process.env.KITSU_DELAY_MS ?? 900));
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

async function fetchKitsu(search: string): Promise<KitsuAnime[]> {
  const url = `https://kitsu.io/api/edge/anime?filter%5Btext%5D=${encodeURIComponent(search)}&page%5Blimit%5D=5`;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    let response: Response;
    try {
      response = await fetch(url, {
        headers: {
          Accept: "application/vnd.api+json",
          "Content-Type": "application/vnd.api+json",
        },
        signal: AbortSignal.timeout(30_000),
      });
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 2000 * (attempt + 1)));
      continue;
    }
    if (response.status === 429) {
      const wait = Number(response.headers.get("retry-after") ?? 5) * 1000;
      await new Promise((resolve) => setTimeout(resolve, Math.max(wait, 5000)));
      continue;
    }
    if (!response.ok) throw new Error(`Kitsu HTTP ${response.status}`);
    const json = (await response.json()) as { data?: KitsuAnime[] };
    return json.data ?? [];
  }
  return [];
}

function pick(titles: string[], candidates: KitsuAnime[]): KitsuAnime | null {
  let best: KitsuAnime | null = null;
  let bestScore = 0;
  for (const candidate of candidates) {
    const attrs = candidate.attributes;
    if (!attrs) continue;
    const names = [
      attrs.canonicalTitle,
      ...Object.values(attrs.titles ?? {}).filter((name): name is string => Boolean(name)),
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
              OR TRIM(COALESCE(poster_url, '')) = ''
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
let filledTrailer = 0;

for (const row of rows) {
  const titles = [row.title, row.title_alt].filter((name): name is string => Boolean(name));
  let found: KitsuAnime | null = null;
  try {
    found = pick(titles, await fetchKitsu(row.title));
    if (!found && row.title_alt) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      found = pick(titles, await fetchKitsu(row.title_alt));
    }
  } catch (error) {
    console.error(`gagal cari "${row.title}": ${(error as Error).message}`);
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    continue;
  }
  await new Promise((resolve) => setTimeout(resolve, delayMs));
  if (!found?.attributes) continue;
  matched += 1;

  const attrs = found.attributes;
  const poster =
    (row.poster_url ?? "").trim() ||
    attrs.posterImage?.large ||
    attrs.posterImage?.medium ||
    attrs.posterImage?.original ||
    "";
  const type = (row.type ?? "").trim() || mapType(attrs.subtype);
  const year = row.year ?? (Number(attrs.startDate?.slice(0, 4)) || null);
  const synopsis = (row.synopsis ?? "").trim() || (attrs.synopsis ?? "").trim().slice(0, 4000);
  const season = (row.season ?? "").trim() || seasonFromDate(attrs.startDate);
  const trailer =
    (row.trailer_url ?? "").trim() ||
    (attrs.youtubeVideoId ? `https://www.youtube.com/watch?v=${attrs.youtubeVideoId}` : "");

  const same =
    poster === (row.poster_url ?? "") &&
    type === (row.type ?? "") &&
    year === (row.year ?? null) &&
    synopsis === (row.synopsis ?? "") &&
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
                season = CASE WHEN TRIM(COALESCE(season, '')) = '' THEN ? ELSE season END,
                trailer_url = CASE WHEN TRIM(COALESCE(trailer_url, '')) = '' THEN ? ELSE trailer_url END
            WHERE id = ?`,
      args: [
        poster,
        type,
        year,
        synopsis || null,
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
    filledSeason,
    filledTrailer,
  })
);
client.close();

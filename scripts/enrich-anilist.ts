/**
 * Enrichment metadata lewat AniList GraphQL (gratis, tanpa API key).
 *
 * Mengisi poster, tipe, tahun, dan sinopsis yang masih kosong untuk judul
 * HIDDEN. Pencocokan judul dibuat ketat (persis atau skor token >= 0.8)
 * supaya tidak salah tempel metadata.
 *
 * Pemakaian:
 *   npx tsx scripts/enrich-anilist.ts [--limit=200] [--dry-run]
 *
 * Env: ANILIST_LIMIT (default 200), ANILIST_DELAY_MS (default 900).
 */
import { createAnimeHubTursoClient } from "../src/lib/animehub/turso/client";
import { ensureTursoSchema } from "../src/lib/animehub/turso/schema";

type Row = {
  id: string;
  title: string;
  title_alt: string | null;
  poster_url: string | null;
  type: string;
  year: number | null;
  synopsis: string | null;
  studio: string | null;
  season: string | null;
  first_aired_at: number | null;
};

type Media = {
  id: number;
  title?: { romaji?: string | null; english?: string | null; native?: string | null };
  synonyms?: string[] | null;
  format?: string | null;
  episodes?: number | null;
  startDate?: {
    year?: number | null;
    month?: number | null;
    day?: number | null;
  } | null;
  coverImage?: { large?: string | null } | null;
  description?: string | null;
  season?: string | null;
  studios?: { nodes?: ({ name?: string | null } | null)[] | null } | null;
};

const limitArg = process.argv.find((arg) => arg.startsWith("--limit="));
const limit = Math.max(1, Number(limitArg?.slice("--limit=".length) ?? process.env.ANILIST_LIMIT ?? 200));
const delayMs = Math.max(0, Number(process.env.ANILIST_DELAY_MS ?? 900));
const dryRun = process.argv.includes("--dry-run");

const MEDIA_FIELDS = `
      id
      title { romaji english native }
      synonyms
      format
      episodes
      startDate { year month day }
      coverImage { large }
      description(asHtml: false)
      season
      studios { nodes { name } }
`;

const QUERY = `query ($search: String) {
  Page(perPage: 5) {
    media(search: $search, type: ANIME) {
${MEDIA_FIELDS}
    }
  }
}`;

// Beberapa judul dalam satu permintaan memakai alias GraphQL:
// b0: Page(search: $s0), b1: Page(search: $s1), ...
const batchQueries = new Map<number, string>();
function batchQuery(size: number): string {
  const cached = batchQueries.get(size);
  if (cached) return cached;
  const vars = Array.from({ length: size }, (_, index) => `$s${index}: String`).join(", ");
  const blocks = Array.from(
    { length: size },
    (_, index) =>
      `  b${index}: Page(perPage: 5) { media(search: $s${index}, type: ANIME) {${MEDIA_FIELDS} } }`,
  ).join("\n");
  const query = `query (${vars}) {\n${blocks}\n}`;
  batchQueries.set(size, query);
  return query;
}

const NOISE = new Set([
  "sub",
  "indo",
  "indonesia",
  "subtitle",
  "dub",
  "jp",
  "bd",
  "batch",
  "eps",
  "episode",
]);

function norm(value: string | null | undefined): string {
  return (value ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function clean(value: string | null | undefined): string {
  return norm(value)
    .split(" ")
    .filter((token) => token && !NOISE.has(token))
    .join(" ");
}

function score(title: string, candidate: string): number {
  const a = clean(title).split(" ").filter(Boolean);
  const b = clean(candidate).split(" ").filter(Boolean);
  if (a.length === 0 || b.length === 0) return 0;
  const setB = new Set(b);
  let shared = 0;
  for (const token of new Set(a)) if (setB.has(token)) shared += 1;
  return shared / Math.max(new Set(a).size, setB.size);
}

function pickMedia(titles: string[], media: Media[]): Media | null {
  let best: Media | null = null;
  let bestScore = 0;
  for (const item of media) {
    const names = [
      item.title?.romaji,
      item.title?.english,
      item.title?.native,
      ...(item.synonyms ?? []),
    ].filter((name): name is string => Boolean(name));
    for (const name of names) {
      for (const title of titles) {
        if (norm(title) && norm(title) === norm(name)) return item;
        if (clean(title) && clean(title) === clean(name)) return item;
        // Judul sumber sering tidak memuat subjudul: "Kizoku Tensei" vs
        // "Kizoku Tensei: Megumareta Umare kara ...". Terima bila salah satu
        // judul memuat judul lainnya sebagai kata utuh dan cukup spesifik.
        const a = clean(title);
        const b = clean(name);
        if (a.split(" ").length >= 2 || b.split(" ").length >= 2) {
          if (` ${b} `.includes(` ${a} `) || ` ${a} `.includes(` ${b} `)) return item;
        }
        const value = score(title, name);
        if (value > bestScore) {
          bestScore = value;
          best = item;
        }
      }
    }
  }
  return bestScore >= 0.8 ? best : null;
}

function cleanSynopsis(raw: string | null | undefined): string {
  if (!raw) return "";
  return raw
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/\(Source:[^)]*\)/gi, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .slice(0, 1200);
}

function mapFormat(format: string | null | undefined): string {
  switch (format) {
    case "TV":
      return "TV";
    case "TV_SHORT":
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

async function postAnilist(
  query: string,
  variables: Record<string, string>,
): Promise<Record<string, { media?: Media[] } | undefined>> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const response = await fetch("https://graphql.anilist.co", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ query, variables }),
    });
    if (response.status === 429) {
      const wait = Number(response.headers.get("retry-after") ?? 30) * 1000;
      await new Promise((resolve) => setTimeout(resolve, Math.min(wait, 60_000)));
      continue;
    }
    if (!response.ok) throw new Error(`AniList HTTP ${response.status}`);
    const json = (await response.json()) as {
      data?: Record<string, unknown>;
      errors?: { message?: string }[];
    };
    if (json.errors?.length) throw new Error(json.errors[0]?.message ?? "AniList error");
    return (json.data ?? {}) as Record<string, { media?: Media[] } | undefined>;
  }
  return {};
}

async function fetchMedia(search: string): Promise<Media[]> {
  const data = await postAnilist(QUERY, { search });
  return data.Page?.media ?? [];
}

/** Satu permintaan HTTP untuk beberapa judul sekaligus. */
async function fetchBatch(searches: string[]): Promise<Media[][]> {
  if (!searches.length) return [];
  const variables: Record<string, string> = {};
  searches.forEach((search, index) => {
    variables[`s${index}`] = search;
  });
  const data = await postAnilist(batchQuery(searches.length), variables);
  return searches.map((_, index) => data[`b${index}`]?.media ?? []);
}

const client = createAnimeHubTursoClient();
await ensureTursoSchema(client);
const result = await client.execute({
  sql: `SELECT id, title, title_alt, poster_url, type, year, synopsis, studio, season, first_aired_at
        FROM anime
        WHERE (
            publication_status = 'HIDDEN'
            AND (
              TRIM(COALESCE(poster_url, '')) = ''
              OR TRIM(COALESCE(type, '')) = ''
              OR year IS NULL
              OR TRIM(COALESCE(synopsis, '')) = ''
            )
          )
          OR (
            publication_status IN ('PLAYABLE', 'COMING_SOON')
            AND (
              TRIM(COALESCE(studio, '')) = ''
              OR TRIM(COALESCE(season, '')) = ''
              OR first_aired_at IS NULL
            )
          )
        ORDER BY CASE publication_status
                   WHEN 'PLAYABLE' THEN 0
                   WHEN 'COMING_SOON' THEN 1
                   ELSE 2
                 END,
                 updated_at ASC
        LIMIT ?`,
  args: [limit],
});
const rows = result.rows as unknown as Row[];
console.log(`kandidat: ${rows.length}`);

function firstAiredFrom(
  startDate:
    | { year?: number | null; month?: number | null; day?: number | null }
    | null
    | undefined
): number | null {
  const year = startDate?.year;
  const month = startDate?.month;
  const day = startDate?.day;
  if (!year || !month || !day) return null;
  const time = Date.UTC(year, month - 1, day);
  return Number.isFinite(time) ? time : null;
}

let matched = 0;
let changed = 0;
let filledPoster = 0;
let filledType = 0;
let filledYear = 0;
let filledSynopsis = 0;
let filledStudio = 0;
let filledSeason = 0;
let filledFirstAired = 0;

const batchSize = Math.max(1, Math.min(10, Number(process.env.ANILIST_BATCH ?? 6)));
let batchCount = 0;

for (let base = 0; base < rows.length; base += batchSize) {
  const chunk = rows.slice(base, base + batchSize);
  let batchResults: Media[][] = [];
  try {
    batchResults = await fetchBatch(chunk.map((row) => row.title));
    batchCount += 1;
  } catch (error) {
    console.error(`gagal batch ${base}: ${(error as Error).message}`);
    batchResults = chunk.map(() => []);
  }
  await new Promise((resolve) => setTimeout(resolve, delayMs));

  for (let index = 0; index < chunk.length; index += 1) {
    const row = chunk[index];
    const titles = [row.title, row.title_alt].filter((name): name is string => Boolean(name));
    let picked: Media | null = null;
    try {
      picked = pickMedia(titles, batchResults[index] ?? []);
      const cleaned = clean(row.title);
      if (!picked && cleaned && cleaned !== norm(row.title)) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        picked = pickMedia(titles, await fetchMedia(cleaned));
      }
    } catch (error) {
      console.error(`gagal cari "${row.title}": ${(error as Error).message}`);
      continue;
    }
    if (!picked) continue;
    matched += 1;

  const poster = (row.poster_url ?? "").trim() || picked.coverImage?.large || "";
  const type = (row.type ?? "").trim() || mapFormat(picked.format);
  const year = row.year ?? picked.startDate?.year ?? null;
  const synopsis = (row.synopsis ?? "").trim() || cleanSynopsis(picked.description);
  const studio =
    (row.studio ?? "").trim() ||
    (picked.studios?.nodes ?? [])
      .map((node) => (node?.name ?? "").trim())
      .filter(Boolean)[0] ||
    "";
  const season = (row.season ?? "").trim() || (picked.season ?? "").trim();
  const firstAired = row.first_aired_at ?? firstAiredFrom(picked.startDate);
  const same =
    poster === (row.poster_url ?? "") &&
    type === (row.type ?? "") &&
    year === row.year &&
    synopsis === (row.synopsis ?? "") &&
    studio === (row.studio ?? "") &&
    season === (row.season ?? "") &&
    firstAired === row.first_aired_at;
  if (same || (!poster && !type && year === null && !synopsis)) continue;

  if (!dryRun) {
    await client.execute({
      sql: `UPDATE anime
            SET poster_url = CASE WHEN TRIM(COALESCE(poster_url, '')) = '' THEN ? ELSE poster_url END,
                type = CASE WHEN TRIM(COALESCE(type, '')) = '' THEN ? ELSE type END,
                year = COALESCE(year, ?),
                synopsis = CASE WHEN TRIM(COALESCE(synopsis, '')) = '' THEN ? ELSE synopsis END,
                studio = CASE WHEN TRIM(COALESCE(studio, '')) = '' THEN ? ELSE studio END,
                season = CASE WHEN TRIM(COALESCE(season, '')) = '' THEN ? ELSE season END,
                first_aired_at = COALESCE(first_aired_at, ?)
            WHERE id = ?`,
      args: [
        poster,
        type,
        year,
        synopsis || null,
        studio || null,
        season || null,
        firstAired,
        row.id,
      ],
    });

    const provenanceFields: string[] = [];
    if (!(row.poster_url ?? "").trim() && poster) provenanceFields.push("poster_url");
    if (!(row.type ?? "").trim() && type) provenanceFields.push("type");
    if (row.year === null && year !== null) provenanceFields.push("year");
    if (!(row.synopsis ?? "").trim() && synopsis) provenanceFields.push("synopsis");
    if (!(row.studio ?? "").trim() && studio) provenanceFields.push("studio");
    if (!(row.season ?? "").trim() && season) provenanceFields.push("season");
    if (row.first_aired_at === null && firstAired !== null) provenanceFields.push("first_aired_at");

    for (const field of provenanceFields) {
      await client.execute({
        sql: `INSERT INTO metadata_provenance (anime_id, field, source, updated_at)
              VALUES (?, ?, 'anilist', ?)
              ON CONFLICT(anime_id, field) DO UPDATE SET
                source = excluded.source,
                updated_at = excluded.updated_at`,
        args: [row.id, field, Date.now()],
      });
    }
  }
  changed += 1;
  if (!(row.poster_url ?? "").trim() && poster) filledPoster += 1;
  if (!(row.type ?? "").trim() && type) filledType += 1;
  if (row.year === null && year !== null) filledYear += 1;
  if (!(row.synopsis ?? "").trim() && synopsis) filledSynopsis += 1;
  if (!(row.studio ?? "").trim() && studio) filledStudio += 1;
  if (!(row.season ?? "").trim() && season) filledSeason += 1;
  if (row.first_aired_at === null && firstAired !== null) filledFirstAired += 1;
  }
}

console.log(
  JSON.stringify({
    dryRun,
    batchSize,
    batchCount,
    matched,
    changed,
    filledPoster,
    filledType,
    filledYear,
    filledSynopsis,
    filledStudio,
    filledSeason,
    filledFirstAired,
  }),
);
client.close();

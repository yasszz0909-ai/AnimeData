/**
 * Fase 2: enrichment metadata anime dari dataset
 * manami-project/anime-offline-database. Mengisi poster, tipe, dan tahun
 * yang kosong berdasarkan kecocokan judul (judul utama + sinonim).
 *
 * Pemakaian: npx tsx scripts/enrich-metadata.ts <path-dataset.json>
 */
import { readFileSync } from "node:fs";
import { createAnimeHubTursoClient } from "../src/lib/animehub/turso/client";

type DatasetEntry = {
  title?: string;
  type?: string;
  episodes?: number;
  status?: string;
  animeSeason?: { season?: string; year?: number };
  picture?: string;
  thumbnail?: string;
  synonyms?: string[];
  sources?: string[];
};

type Row = {
  id: string;
  title: string;
  title_alt: string | null;
  poster_url: string | null;
  type: string;
  year: number | null;
};

const datasetPath = process.argv[2] ?? "anime-offline-database.json";
const parsed = JSON.parse(readFileSync(datasetPath, "utf8")) as
  | { data?: DatasetEntry[] }
  | DatasetEntry[];
const entries: DatasetEntry[] = Array.isArray(parsed) ? parsed : parsed.data ?? [];

function norm(value: string | null | undefined): string {
  return (value ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/** Buang penanda situs sumber supaya cocok dengan judul asli. */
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

function clean(value: string | null | undefined): string {
  return norm(value)
    .split(" ")
    .filter((token) => token && !NOISE.has(token))
    .join(" ");
}

const byTitle = new Map<string, DatasetEntry>();
for (const entry of entries) {
  for (const name of [entry.title, ...(entry.synonyms ?? [])]) {
    const key = norm(name);
    if (!key) continue;
    if (!byTitle.has(key)) byTitle.set(key, entry);
  }
}
console.log(`dataset: ${entries.length} entri, ${byTitle.size} kunci judul`);

// Indeks token untuk pencocokan fuzzy (judul sumber sering terpotong/typo).
const tokenIndex = new Map<string, string[]>();
for (const key of byTitle.keys()) {
  for (const token of new Set(key.split(" "))) {
    if (token.length < 3) continue;
    const list = tokenIndex.get(token);
    if (list) list.push(key);
    else tokenIndex.set(token, [key]);
  }
}

function fuzzyFind(title: string): DatasetEntry | undefined {
  const tokens = clean(title).split(" ").filter((token) => token.length > 1);
  if (tokens.length === 0) return undefined;
  const hits = new Map<string, number>();
  for (const token of new Set(tokens)) {
    for (const key of tokenIndex.get(token) ?? []) {
      hits.set(key, (hits.get(key) ?? 0) + 1);
    }
  }
  let bestKey = "";
  let bestScore = 0;
  for (const [key, shared] of hits) {
    const other = key.split(" ").filter(Boolean).length;
    const score = shared / Math.max(tokens.length, other);
    if (score > bestScore) {
      bestScore = score;
      bestKey = key;
    }
  }
  return bestScore >= 0.8 ? byTitle.get(bestKey) : undefined;
}

function findEntry(title: string, titleAlt: string | null): DatasetEntry | undefined {
  const names = [title, titleAlt].filter((name): name is string => Boolean(name));
  for (const name of names) {
    const direct = byTitle.get(norm(name));
    if (direct) return direct;
  }
  for (const name of names) {
    const cleaned = byTitle.get(clean(name));
    if (cleaned) return cleaned;
  }
  for (const name of names) {
    const fuzzy = fuzzyFind(name);
    if (fuzzy) return fuzzy;
  }
  return undefined;
}

const client = createAnimeHubTursoClient();
const result = await client.execute(
  `SELECT id, title, title_alt, poster_url, type, year
   FROM anime
   WHERE TRIM(COALESCE(poster_url, '')) = ''
      OR TRIM(COALESCE(type, '')) = ''
      OR year IS NULL`
);
const rows = result.rows as unknown as Row[];
console.log(`kandidat di database: ${rows.length}`);

let matched = 0;
let changed = 0;
let filledPoster = 0;
let filledType = 0;
let filledYear = 0;

for (const row of rows) {
  const entry = findEntry(row.title, row.title_alt);
  if (!entry) continue;
  matched += 1;

  const poster = (row.poster_url ?? "").trim() || entry.picture || entry.thumbnail || "";
  const type = (row.type ?? "").trim() || entry.type || "";
  const year = row.year ?? entry.animeSeason?.year ?? null;
  if (!poster && !type && year === null) continue;
  if (
    poster === (row.poster_url ?? "") &&
    type === (row.type ?? "") &&
    year === row.year
  ) {
    continue;
  }

  await client.execute({
    sql: `UPDATE anime
          SET poster_url = CASE WHEN TRIM(COALESCE(poster_url,'')) = '' THEN ? ELSE poster_url END,
              type = CASE WHEN TRIM(COALESCE(type,'')) = '' THEN ? ELSE type END,
              year = COALESCE(year, ?)
          WHERE id = ?`,
    args: [poster, type, year, row.id],
  });
  changed += 1;
  if (!(row.poster_url ?? "").trim() && poster) filledPoster += 1;
  if (!(row.type ?? "").trim() && type) filledType += 1;
  if (row.year === null && year !== null) filledYear += 1;
}

console.log(
  JSON.stringify({ matched, changed, filledPoster, filledType, filledYear })
);
client.close();

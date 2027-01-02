/**
 * Impor judul "belum tayang" (NOT_YET_RELEASED) dari AniList untuk musim
 * berjalan dan musim berikutnya, supaya bagian "Segera Tayang" (COMING_SOON)
 * di katalog punya isi — sumber stream Indonesia hampir tidak pernah
 * menyediakan daftar judul yang belum tayang.
 *
 * Baris baru masuk sebagai source_status='UPCOMING'. Judul yang sudah
 * PLAYABLE tidak pernah diturunkan statusnya.
 *
 * Pemakaian:
 *   npx tsx scripts/import-upcoming.ts [--limit=40] [--dry-run]
 *
 * Env: UPCOMING_LIMIT (default 40 per musim), UPCOMING_DELAY_MS (default 800).
 */
import { randomUUID } from "node:crypto";

import { asciiSlug, cleanText } from "../src/lib/animehub/text";
import { createAnimeHubTursoClient } from "../src/lib/animehub/turso/client";
import { ensureTursoSchema } from "../src/lib/animehub/turso/schema";

const limitArg = process.argv.find((arg) => arg.startsWith("--limit="));
const perSeason = Math.max(
  1,
  Number(limitArg?.slice("--limit=".length) ?? process.env.UPCOMING_LIMIT ?? 40)
);
const delayMs = Math.max(0, Number(process.env.UPCOMING_DELAY_MS ?? 800));
const dryRun = process.argv.includes("--dry-run");

type AniListMedia = {
  id: number;
  title?: { romaji?: string | null; english?: string | null; native?: string | null } | null;
  coverImage?: { large?: string | null } | null;
  format?: string | null;
  description?: string | null;
  season?: string | null;
  seasonYear?: number | null;
  genres?: string[] | null;
  studios?: { nodes?: Array<{ name?: string | null }> | null } | null;
  startDate?: { year?: number | null; month?: number | null; day?: number | null } | null;
};

const QUERY = `query ($season: MediaSeason, $seasonYear: Int, $perPage: Int) {
  Page(page: 1, perPage: $perPage) {
    media(season: $season, seasonYear: $seasonYear, status: NOT_YET_RELEASED,
          sort: POPULARITY_DESC, type: ANIME) {
      id
      title { romaji english native }
      coverImage { large }
      format
      description(asHtml: false)
      season
      seasonYear
      genres
      studios { nodes { name } }
      startDate { year month day }
    }
  }
}`;

/** Tanggal tayang pertama (epoch ms) dari AniList startDate. */
function firstAiredFrom(
  startDate: { year?: number | null; month?: number | null; day?: number | null } | null | undefined
): number | null {
  const year = startDate?.year;
  const month = startDate?.month;
  const day = startDate?.day;
  if (!year || !month || !day) return null;
  const time = Date.UTC(year, month - 1, day);
  return Number.isFinite(time) ? time : null;
}

function mapFormat(format: string | null | undefined): string {
  switch (format) {
    case "TV":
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

function seasonAt(date: Date): { season: string; year: number } {
  const month = date.getUTCMonth() + 1;
  const season =
    month <= 3 ? "WINTER" : month <= 6 ? "SPRING" : month <= 9 ? "SUMMER" : "FALL";
  return { season, year: date.getUTCFullYear() };
}

function nextSeason(season: string, year: number): { season: string; year: number } {
  switch (season) {
    case "WINTER":
      return { season: "SPRING", year };
    case "SPRING":
      return { season: "SUMMER", year };
    case "SUMMER":
      return { season: "FALL", year };
    default:
      return { season: "WINTER", year: year + 1 };
  }
}

function cleanSynopsis(value: string | null | undefined): string {
  return cleanText(value ?? "")
    .replace(/<[^>]+>/g, "")
    .replace(/\(Source:[^)]*\)/gi, "")
    .slice(0, 1200);
}

async function fetchSeason(season: string, year: number): Promise<AniListMedia[]> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const response = await fetch("https://graphql.anilist.co", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          query: QUERY,
          variables: { season, seasonYear: year, perPage: Math.min(perSeason, 50) },
        }),
      });
      if (response.status === 429) {
        const wait = Number(response.headers.get("retry-after") ?? 20) * 1000;
        await new Promise((resolve) => setTimeout(resolve, Math.min(wait, 60_000)));
        continue;
      }
      if (!response.ok) throw new Error(`AniList HTTP ${response.status}`);
      const json = (await response.json()) as {
        data?: { Page?: { media?: AniListMedia[] } };
      };
      return json.data?.Page?.media ?? [];
    } catch (error) {
      if (attempt === 2) {
        console.error(`AniList ${season} ${year} gagal: ${String(error)}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 3000));
    }
  }
  return [];
}

const now = Date.now();
const currentYear = new Date(now).getUTCFullYear();
const current = seasonAt(new Date(now));
const upcoming = nextSeason(current.season, current.year);

const client = createAnimeHubTursoClient();
await ensureTursoSchema(client);

let inserted = 0;
let updated = 0;
let comingSoon = 0;

for (const target of [current, upcoming]) {
  const media = await fetchSeason(target.season, target.year);
  console.log(`${target.season} ${target.year}: ${media.length} judul`);
  for (const item of media) {
    const title = cleanText(
      item.title?.romaji ?? item.title?.english ?? item.title?.native ?? ""
    );
    if (!title) continue;
    const slug = asciiSlug(title);
    if (!slug) continue;
    const poster = item.coverImage?.large ?? null;
    const type = mapFormat(item.format);
    const year = item.seasonYear ?? target.year;
    const season = (item.season ?? target.season).toUpperCase();
    const synopsis = cleanSynopsis(item.description) || null;
    const studio = cleanText(item.studios?.nodes?.[0]?.name ?? "") || null;
    const genres = JSON.stringify(item.genres ?? []);
    const eligible =
      Boolean(poster) && type !== "" && year >= currentYear ? 1 : 0;
    const firstAiredAt = firstAiredFrom(item.startDate);

    const existing = await client.execute({
      sql: "SELECT id, publication_status, poster_url, type FROM anime WHERE canonical_key = ? OR slug = ? LIMIT 1",
      args: [slug, slug],
    });

    if (existing.rows.length > 0) {
      const row = existing.rows[0] as unknown as {
        id: string;
        publication_status: string;
        poster_url: string | null;
        type: string | null;
      };
      const stillEligible =
        ((row.poster_url ?? "").trim() !== "" || Boolean(poster)) &&
        ((row.type ?? "").trim() !== "" || type !== "") &&
        year >= currentYear
          ? 1
          : 0;
      if (dryRun) {
        updated += 1;
        continue;
      }
      await client.execute({
        sql: `UPDATE anime SET
                source_status = CASE WHEN publication_status = 'PLAYABLE' THEN source_status ELSE 'UPCOMING' END,
                poster_url = COALESCE(NULLIF(TRIM(COALESCE(poster_url, '')), ''), ?),
                type = COALESCE(NULLIF(TRIM(COALESCE(type, '')), ''), ?),
                year = COALESCE(year, ?),
                season = COALESCE(NULLIF(TRIM(COALESCE(season, '')), ''), ?),
                synopsis = COALESCE(NULLIF(TRIM(COALESCE(synopsis, '')), ''), ?),
                studio = COALESCE(NULLIF(TRIM(COALESCE(studio, '')), ''), ?),
                genres = CASE WHEN COALESCE(TRIM(genres), '') IN ('', '[]') THEN ? ELSE genres END,
                publication_status = CASE
                  WHEN publication_status = 'PLAYABLE' THEN 'PLAYABLE'
                  WHEN ? = 1 THEN 'COMING_SOON'
                  ELSE publication_status END,
                first_aired_at = COALESCE(first_aired_at, ?),
                updated_at = ?
              WHERE id = ?`,
        args: [
          poster,
          type || null,
          year,
          season,
          synopsis,
          studio,
          genres,
          stillEligible,
          firstAiredAt,
          now,
          row.id,
        ],
      });
      updated += 1;
      if (stillEligible && row.publication_status !== "PLAYABLE") comingSoon += 1;
    } else {
      if (dryRun) {
        inserted += 1;
        continue;
      }
      const id = `an${randomUUID().replace(/-/g, "")}`;
      await client.execute({
        sql: `INSERT INTO anime (
                id, canonical_key, slug, title, title_alt, type, genres,
                publication_status, source_status, year, season, poster_url,
                synopsis, studio, first_aired_at, created_at, updated_at
              ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        args: [
          id,
          slug,
          slug,
          title,
          item.title?.english ?? null,
          type,
          genres,
          eligible ? "COMING_SOON" : "HIDDEN",
          "UPCOMING",
          year,
          season,
          poster,
          synopsis,
          studio,
          firstAiredAt,
          now,
          now,
        ],
      });
      inserted += 1;
      if (eligible) comingSoon += 1;
    }
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
}

console.log(
  JSON.stringify({ dryRun, inserted, updated, comingSoon, seasons: [current, upcoming] })
);
client.close();

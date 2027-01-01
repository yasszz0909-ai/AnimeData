/**
 * Ekspor snapshot katalog AnimeHub dari Turso ke file statis.
 *
 * Snapshot dipakai Yas-Hub sebagai sumber baca katalog (cari, filter, sort,
 * paginasi, detail). Metadata stream ikut diekspor (embed_url + media_url);
 * Yas-Hub me-resolve ulang URL media dari embed saat diputar, jadi URL yang
 * kedaluwarsa tidak masalah.
 *
 * Usage:
 *   npx tsx scripts/export-snapshot.ts
 *   npx tsx scripts/export-snapshot.ts --out snapshot
 *   npx tsx scripts/export-snapshot.ts --out .snapshot --limit 10   (uji cepat)
 *
 * Output:
 *   manifest.json               versi, waktu, jumlah, daftar chunk
 *   catalog-000.json ..          array judul (TursoCatalogAnime)
 *   episodes-000.json ..         { [slug]: episode[] } per bucket hash
 */
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { createAnimeHubTursoClient } from "../src/lib/animehub/turso/client";
import { ensureTursoSchema } from "../src/lib/animehub/turso/schema";

const CHUNK_COUNT = 8;
const CATALOG_CHUNK_SIZE = 250;

function readArg(name: string): string | null {
  const index = process.argv.indexOf(`--${name}`);
  if (index === -1) return null;
  return process.argv[index + 1] ?? null;
}

const limitArg = readArg("limit");
const limit = limitArg ? Math.max(1, Number(limitArg) || 0) : null;
const outDir = readArg("out") ?? "snapshot";

/** Hash stabil (FNV-1a 32-bit) — harus sama dengan yang dipakai Yas-Hub. */
function bucketOf(slug: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < slug.length; i += 1) {
    hash ^= slug.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash % CHUNK_COUNT;
}

function asNumberOrNull(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseGenres(value: unknown): string[] {
  if (typeof value !== "string" || !value) return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string")
      : [];
  } catch {
    return [];
  }
}

interface SnapshotAnime {
  id: string;
  slug: string;
  title: string;
  titleAlt: string | null;
  synopsis: string | null;
  posterUrl: string | null;
  year: number | null;
  type: string | null;
  genres: string[];
  totalEpisodes: number | null;
  regularEpisodeCount: number | null;
  verifiedEpisodeCount: number | null;
  publicationStatus: string;
  sourceStatus: string;
  firstAiredAt: number | null;
  lastEpisodeAt: number | null;
  airingDay: number | null;
  airingTime: string | null;
  airingStatus: string | null;
  airingEpisode: number | null;
  airingAt: number | null;
  airingUpdatedAt: number | null;
  trailerUrl: string | null;
  studio: string | null;
  season: string | null;
  updatedAt: number;
  viewCount: number;
  lastViewedAt: number | null;
}

interface SnapshotStream {
  id: string;
  quality: string;
  server: string;
  playbackMode: "direct" | "embed";
  embedUrl?: string;
  mediaUrl?: string;
  mediaType?: "mp4" | "hls";
  headers?: Record<string, string>;
  expiresAt?: number;
}

interface SnapshotEpisode {
  id: string;
  number?: number;
  episodeKey: string;
  title: string | null;
  isSpecial: boolean;
  verifiedAt: number | null;
  streams?: SnapshotStream[];
}

function parseHeaders(value: unknown): Record<string, string> {
  if (typeof value !== "string" || !value) return {};
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [key, entry] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof entry === "string") out[key] = entry;
    }
    return out;
  } catch {
    return {};
  }
}

function qualityRank(quality: string): number {
  const match = quality.match(/(\d{3,4})/);
  return match ? Number(match[1]) : 0;
}

function toStream(row: Record<string, unknown>): SnapshotStream {
  const playbackMode = String(row.playback_mode ?? "direct") === "embed" ? "embed" : "direct";
  const mediaType = String(row.media_type ?? "mp4") === "hls" ? "hls" : "mp4";
  const embedUrl = row.embed_url ? String(row.embed_url) : "";
  const mediaUrl = row.media_url ? String(row.media_url) : "";
  const headers = parseHeaders(row.headers);
  return {
    id: String(row.id),
    quality: String(row.quality ?? "Default"),
    server: String(row.server ?? ""),
    playbackMode,
    ...(embedUrl ? { embedUrl } : {}),
    ...(mediaUrl ? { mediaUrl } : {}),
    mediaType,
    ...(Object.keys(headers).length ? { headers } : {}),
    expiresAt: asNumberOrNull(row.expires_at) ?? undefined,
  };
}

function toAnime(row: Record<string, unknown>): SnapshotAnime {
  return {
    id: String(row.id),
    slug: String(row.slug),
    title: String(row.title),
    titleAlt: row.title_alt ? String(row.title_alt) : null,
    synopsis: row.synopsis ? String(row.synopsis) : null,
    posterUrl: row.poster_url ? String(row.poster_url) : null,
    year: asNumberOrNull(row.year),
    type: row.type ? String(row.type) : null,
    genres: parseGenres(row.genres),
    totalEpisodes: asNumberOrNull(row.total_episodes),
    regularEpisodeCount: asNumberOrNull(row.regular_episode_count),
    verifiedEpisodeCount: asNumberOrNull(row.verified_episode_count),
    publicationStatus: String(row.publication_status),
    sourceStatus: String(row.source_status),
    firstAiredAt: asNumberOrNull(row.first_aired_at),
    lastEpisodeAt: asNumberOrNull(row.last_episode_at),
    airingDay: asNumberOrNull(row.airing_day),
    airingTime: row.airing_time ? String(row.airing_time) : null,
    airingStatus: row.airing_status ? String(row.airing_status) : null,
    airingEpisode: asNumberOrNull(row.airing_episode),
    airingAt: asNumberOrNull(row.airing_at),
    airingUpdatedAt: asNumberOrNull(row.airing_updated_at),
    trailerUrl: row.trailer_url ? String(row.trailer_url) : null,
    studio: row.studio ? String(row.studio) : null,
    season: row.season ? String(row.season) : null,
    updatedAt: Number(row.updated_at),
    viewCount: Number(row.view_count ?? 0),
    lastViewedAt: asNumberOrNull(row.last_viewed_at),
  };
}

function toEpisode(row: Record<string, unknown>): SnapshotEpisode {
  const number = asNumberOrNull(row.number);
  return {
    id: String(row.id),
    ...(number === null ? {} : { number }),
    episodeKey: String(row.episode_key),
    title: row.title ? String(row.title) : null,
    isSpecial: Number(row.is_special) === 1,
    verifiedAt: asNumberOrNull(row.verified_at),
  };
}

async function main() {
  const client = createAnimeHubTursoClient();
  try {
    // Pastikan kolom baru (airing_episode, airing_at, ...) ada sebelum
    // snapshot diekspor; DB di branch db-backup bisa tertinggal satu migrasi.
    await ensureTursoSchema(client);
    // 1. Semua judul (semua status; Yas-Hub menyaring HIDDEN).
    const animeResult = await client.execute({
      sql: `SELECT id, slug, title, title_alt, synopsis, poster_url, year, type, genres,
                   total_episodes, regular_episode_count, verified_episode_count,
                   publication_status, source_status, first_aired_at, last_episode_at,
                   airing_day, airing_time, airing_status, airing_episode, airing_at,
                   airing_updated_at, trailer_url, studio, season,
                   updated_at, view_count, last_viewed_at
            FROM anime
            ORDER BY id ASC
            ${limit === null ? "" : "LIMIT ?"}`,
      args: limit === null ? [] : [limit],
    });
    const anime = animeResult.rows.map((row) => toAnime(row as Record<string, unknown>));

    // 2. Episode VERIFIED. Tanpa --limit: ambil semua episode sekaligus
    //    (menghindari IN dengan ribuan placeholder yang ditolak server).
    const slugById = new Map(anime.map((item) => [item.id, item.slug]));
    const episodesBySlug = new Map<string, SnapshotEpisode[]>();
    let episodeCount = 0;

    const episodeQuery =
      limit === null
        ? client.execute(
            `SELECT id, anime_id, number, episode_key, title, is_special, verified_at
             FROM episodes
             WHERE status = 'VERIFIED'`,
          )
        : anime.length > 0
          ? client.execute({
              sql: `SELECT id, anime_id, number, episode_key, title, is_special, verified_at
                    FROM episodes
                    WHERE status = 'VERIFIED' AND anime_id IN (${anime.map(() => "?").join(",")})`,
              args: anime.map((item) => item.id),
            })
          : Promise.resolve(null);

    const episodeResult = await episodeQuery;
    const episodeById = new Map<string, SnapshotEpisode>();
    if (episodeResult) {
      for (const row of episodeResult.rows) {
        const slug = slugById.get(String(row.anime_id));
        if (!slug) continue;
        const episode = toEpisode(row as Record<string, unknown>);
        const list = episodesBySlug.get(slug) ?? [];
        list.push(episode);
        episodesBySlug.set(slug, list);
        episodeById.set(episode.id, episode);
        episodeCount += 1;
      }
    }

    // 2b. Stream episode. URL media bisa kedaluwarsa, tetapi Yas-Hub me-resolve
    //     ulang embed saat diputar, jadi metadata stream tetap aman di snapshot.
    let streamCount = 0;
    try {
      const streamQuery =
        limit === null
          ? client.execute(
              `SELECT id, episode_id, quality, server, playback_mode, embed_url,
                      media_url, media_type, headers, expires_at
               FROM streams
               WHERE stale_at IS NULL`,
            )
          : episodeById.size > 0
            ? client.execute({
                sql: `SELECT id, episode_id, quality, server, playback_mode, embed_url,
                             media_url, media_type, headers, expires_at
                      FROM streams
                      WHERE stale_at IS NULL
                        AND episode_id IN (${Array.from(episodeById.keys()).map(() => "?").join(",")})`,
                args: Array.from(episodeById.keys()),
              })
            : Promise.resolve(null);
      const streamResult = await streamQuery;
      for (const row of streamResult?.rows ?? []) {
        const episode = episodeById.get(String(row.episode_id));
        if (!episode) continue;
        const stream = toStream(row as Record<string, unknown>);
        episode.streams = episode.streams ?? [];
        episode.streams.push(stream);
        streamCount += 1;
      }
    } catch (error) {
      // Tabel streams opsional: katalog tetap diekspor walau stream gagal dibaca.
      console.warn("Stream gagal diekspor:", error);
    }

    // Kualitas tertinggi lebih dulu supaya stream pertama (default pemutar) optimal.
    for (const episode of episodeById.values()) {
      if (episode.streams && episode.streams.length > 1) {
        episode.streams.sort((a, b) => qualityRank(b.quality) - qualityRank(a.quality));
      }
    }

    // 3. Versi katalog (untuk invalidasi cache di sisi klien).
    let version = Date.now();
    try {
      const versionResult = await client.execute(
        "SELECT version FROM catalog_version WHERE id = 1",
      );
      const raw = Number(versionResult.rows[0]?.version ?? 0);
      if (Number.isFinite(raw) && raw > 0) version = raw;
    } catch {
      // tabel opsional — pakai timestamp
    }

    // 4. Tulis file.
    await rm(outDir, { recursive: true, force: true });
    await mkdir(outDir, { recursive: true });

    const catalogFiles: string[] = [];
    for (let index = 0, chunk = 0; index < anime.length; index += CATALOG_CHUNK_SIZE, chunk += 1) {
      const file = `catalog-${String(chunk).padStart(3, "0")}.json`;
      catalogFiles.push(file);
      await writeFile(
        join(outDir, file),
        JSON.stringify(anime.slice(index, index + CATALOG_CHUNK_SIZE)),
        "utf8",
      );
    }

    const buckets: Array<Record<string, SnapshotEpisode[]>> = Array.from(
      { length: CHUNK_COUNT },
      () => ({}),
    );
    for (const [slug, list] of episodesBySlug) {
      buckets[bucketOf(slug)][slug] = list;
    }
    const episodeFiles: string[] = [];
    for (let index = 0; index < CHUNK_COUNT; index += 1) {
      const file = `episodes-${String(index).padStart(3, "0")}.json`;
      episodeFiles.push(file);
      await writeFile(join(outDir, file), JSON.stringify(buckets[index]), "utf8");
    }

    const manifest = {
      version,
      generatedAt: new Date().toISOString(),
      chunkCount: CHUNK_COUNT,
      animeCount: anime.length,
      episodeCount,
      streamCount,
      catalogFiles,
      episodeFiles,
    };
    await writeFile(join(outDir, "manifest.json"), JSON.stringify(manifest, null, 2), "utf8");

    console.log(`Snapshot ditulis ke ${outDir}/`);
    console.log(`- judul: ${manifest.animeCount}`);
    console.log(`- episode: ${manifest.episodeCount}`);
    console.log(`- stream: ${manifest.streamCount}`);
    console.log(`- chunk katalog: ${catalogFiles.length}, chunk episode: ${episodeFiles.length}`);
    console.log(`- versi: ${manifest.version}`);
  } finally {
    client.close();
  }
}

void main().catch((error) => {
  console.error(error);
  process.exit(1);
});

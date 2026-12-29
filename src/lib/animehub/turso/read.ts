import type { InStatement, ResultSet } from "@libsql/client";

export type CatalogPublicationStatus = "HIDDEN" | "COMING_SOON" | "PLAYABLE";
export type CatalogSourceStatus = "ONGOING" | "COMPLETED" | "UPCOMING";

export interface PublicAnime {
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
  publicationStatus: CatalogPublicationStatus;
  sourceStatus: CatalogSourceStatus;
  firstAiredAt: number | null;
  lastEpisodeAt: number | null;
  updatedAt: number;
}

export interface PublicEpisodeStream {
  id: string;
  quality: string;
  playbackMode: "direct" | "embed";
  embedUrl?: string;
}

export interface PublicEpisode {
  id: string;
  number?: number;
  episodeKey: string;
  title: string | null;
  isSpecial: boolean;
  verifiedAt: number | null;
  streams: PublicEpisodeStream[];
}

export interface PublicCatalogDetail {
  anime: PublicAnime;
  episodes: PublicEpisode[];
}

export interface CatalogListResult {
  items: PublicAnime[];
  nextCursor: string | null;
  version: number;
}

export interface CatalogSearchResult {
  items: PublicAnime[];
  version: number;
}

export interface CatalogDetailResult extends PublicCatalogDetail {
  version: number;
}

export interface PlaybackStream {
  streamId: string;
  episodeId: string;
  animeId: string;
  mediaUrl: string;
  embedUrl?: string;
  playbackMode: "direct" | "embed";
  mediaType: "mp4" | "hls";
  headers: Record<string, string>;
  quality: string;
  server: string;
  verifiedAt: number;
  expiresAt: number;
}

type ReadExecutor = {
  execute(stmt: InStatement): Promise<ResultSet>;
};

type CatalogRow = Record<string, unknown>;

const PUBLIC_ANIME_COLUMNS = `
  id, slug, title, title_alt, synopsis, poster_url, year, type, genres,
  total_episodes, regular_episode_count, verified_episode_count,
  publication_status, source_status, first_aired_at, last_episode_at, updated_at
`;
const PUBLIC_ANIME_COLUMNS_ALIASED = PUBLIC_ANIME_COLUMNS.split(",")
  .map((column) => `anime.${column.trim()}`)
  .join(", ")
  .replace(/\n\s*/g, " ");

function asNullableNumber(value: unknown): number | null {
  return value === null || value === undefined ? null : Number(value);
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

function parseHeaders(value: unknown): Record<string, string> {
  if (typeof value !== "string" || !value) return {};
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const headers: Record<string, string> = {};
    for (const [name, headerValue] of Object.entries(parsed)) {
      if (typeof headerValue === "string") headers[name] = headerValue;
    }
    return headers;
  } catch {
    return {};
  }
}

function publicAnime(row: CatalogRow): PublicAnime {
  return {
    id: String(row.id),
    slug: String(row.slug),
    title: String(row.title),
    titleAlt: row.title_alt ? String(row.title_alt) : null,
    synopsis: row.synopsis ? String(row.synopsis) : null,
    posterUrl: row.poster_url ? String(row.poster_url) : null,
    year: asNullableNumber(row.year),
    type: row.type ? String(row.type) : null,
    genres: parseGenres(row.genres),
    totalEpisodes: asNullableNumber(row.total_episodes),
    regularEpisodeCount: asNullableNumber(row.regular_episode_count),
    verifiedEpisodeCount: asNullableNumber(row.verified_episode_count),
    publicationStatus: String(row.publication_status) as CatalogPublicationStatus,
    sourceStatus: String(row.source_status) as CatalogSourceStatus,
    firstAiredAt: asNullableNumber(row.first_aired_at),
    lastEpisodeAt: asNullableNumber(row.last_episode_at),
    updatedAt: Number(row.updated_at),
  };
}

async function readCatalogVersion(executor: ReadExecutor): Promise<number> {
  const result = await executor.execute(
    "SELECT version FROM catalog_version WHERE id = 1",
  );
  return Number(result.rows[0]?.version ?? 0);
}

interface CatalogCursor {
  updatedAt: number;
  id: string;
}

function encodeCursor(cursor: CatalogCursor): string {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

function decodeCursor(value: string): CatalogCursor {
  try {
    const parsed = JSON.parse(
      Buffer.from(value, "base64url").toString("utf8"),
    ) as unknown;
    if (
      parsed &&
      typeof parsed === "object" &&
      typeof (parsed as CatalogCursor).updatedAt === "number" &&
      typeof (parsed as CatalogCursor).id === "string"
    ) {
      return {
        updatedAt: Number((parsed as CatalogCursor).updatedAt),
        id: (parsed as CatalogCursor).id,
      };
    }
  } catch {
    // Fall through to the validation error below.
  }
  throw new Error("Cursor katalog tidak valid");
}

export async function catalogList(
  executor: ReadExecutor,
  args: {
    publicationStatus?: CatalogPublicationStatus;
    cursor?: string | null;
    pageSize?: number;
  },
): Promise<CatalogListResult> {
  const status = args.publicationStatus ?? "PLAYABLE";
  if (status === "HIDDEN") {
    throw new Error("Status katalog tidak valid");
  }

  const pageSize = Math.min(Math.max(args.pageSize ?? 18, 1), 50);
  const cursor = args.cursor ? decodeCursor(args.cursor) : null;
  const cursorSql = cursor
    ? " AND (updated_at < ? OR (updated_at = ? AND id < ?))"
    : "";
  const cursorArgs = cursor
    ? [cursor.updatedAt, cursor.updatedAt, cursor.id]
    : [];

  const result = await executor.execute({
    sql: `SELECT ${PUBLIC_ANIME_COLUMNS}
          FROM anime
          WHERE publication_status = ?${cursorSql}
          ORDER BY updated_at DESC, id DESC
          LIMIT ?`,
    args: [status, ...cursorArgs, pageSize + 1],
  });

  const hasMore = result.rows.length > pageSize;
  const rows = result.rows.slice(0, pageSize);
  const last = rows[rows.length - 1];
  const nextCursor =
    hasMore && last
      ? encodeCursor({ updatedAt: Number(last.updated_at), id: String(last.id) })
      : null;

  return {
    items: rows.map((row) => publicAnime(row as CatalogRow)),
    nextCursor,
    version: await readCatalogVersion(executor),
  };
}

function toFtsQuery(text: string): string | null {
  const tokens = text.toLowerCase().match(/[\p{L}\p{N}]+/gu);
  if (!tokens || tokens.length === 0) return null;
  return tokens
    .map((token) => `title : "${token.replaceAll('"', '""')}"`)
    .join(" AND ");
}

export async function catalogSearch(
  executor: ReadExecutor,
  args: {
    text: string;
    publicationStatus?: CatalogPublicationStatus;
    limit?: number;
  },
): Promise<CatalogSearchResult> {
  const status = args.publicationStatus ?? "PLAYABLE";
  if (status === "HIDDEN") {
    return { items: [], version: await readCatalogVersion(executor) };
  }

  const query = toFtsQuery(args.text);
  if (!query) return { items: [], version: await readCatalogVersion(executor) };

  const limit = Math.min(Math.max(args.limit ?? 20, 1), 50);
  const result = await executor.execute({
    sql: `SELECT ${PUBLIC_ANIME_COLUMNS_ALIASED}
          FROM anime_fts
          JOIN anime ON anime.id = anime_fts.anime_id
          WHERE anime_fts MATCH ? AND anime.publication_status = ?
          ORDER BY bm25(anime_fts) ASC, anime.updated_at DESC, anime.id DESC
          LIMIT ?`,
    args: [query, status, limit],
  });

  return {
    items: result.rows.map((row) => publicAnime(row as CatalogRow)),
    version: await readCatalogVersion(executor),
  };
}

function episodeChunks<T>(values: T[], size = 400): T[][] {
  const chunks: T[][] = [];
  for (let index = 0; index < values.length; index += size) {
    chunks.push(values.slice(index, index + size));
  }
  return chunks;
}

export async function catalogGet(
  executor: ReadExecutor,
  args: { slug: string },
): Promise<CatalogDetailResult | null> {
  const animeResult = await executor.execute({
    sql: `SELECT ${PUBLIC_ANIME_COLUMNS} FROM anime WHERE slug = ?`,
    args: [args.slug],
  });
  const animeRow = animeResult.rows[0] as CatalogRow | undefined;
  if (!animeRow || animeRow.publication_status === "HIDDEN") return null;

  const episodeResult = await executor.execute({
    sql: `SELECT id, number, episode_key, title, is_special, verified_at
          FROM episodes
          WHERE anime_id = ? AND status = 'VERIFIED'`,
    args: [String(animeRow.id)],
  });

  const episodes = episodeResult.rows
    .map((row) => ({
      id: String(row.id),
      number:
        row.number === null || row.number === undefined
          ? undefined
          : Number(row.number),
      episodeKey: String(row.episode_key),
      title: row.title ? String(row.title) : null,
      isSpecial: Number(row.is_special) === 1,
      verifiedAt: asNullableNumber(row.verified_at),
      streams: [] as PublicEpisodeStream[],
    }))
    .sort((a, b) => {
      if (a.number === undefined && b.number === undefined) {
        return a.episodeKey.localeCompare(b.episodeKey);
      }
      if (a.number === undefined) return 1;
      if (b.number === undefined) return -1;
      return a.number - b.number;
    });

  if (episodes.length > 0) {
    const byId = new Map(episodes.map((episode) => [episode.id, episode]));
    for (const chunk of episodeChunks(episodes.map((episode) => episode.id))) {
      const placeholders = chunk.map(() => "?").join(",");
      const streamResult = await executor.execute({
        sql: `SELECT id, episode_id, quality, playback_mode, embed_url, stale_at
              FROM (
                SELECT id, episode_id, quality, playback_mode, embed_url, stale_at,
                       ROW_NUMBER() OVER (
                         PARTITION BY episode_id
                         ORDER BY verified_at DESC, id DESC
                       ) AS stream_rank
                FROM streams
                WHERE episode_id IN (${placeholders})
              )
              WHERE stream_rank <= 10
              ORDER BY episode_id ASC, stream_rank ASC`,
        args: chunk,
      });

      for (const row of streamResult.rows) {
        if (row.stale_at !== null) continue;
        const episode = byId.get(String(row.episode_id));
        if (!episode) continue;
        const mode = String(row.playback_mode ?? "direct") as
          | "direct"
          | "embed";
        episode.streams.push({
          id: String(row.id),
          quality: String(row.quality),
          playbackMode: mode,
          embedUrl:
            mode === "embed" && row.embed_url
              ? String(row.embed_url)
              : undefined,
        });
      }
    }
  }

  return {
    anime: publicAnime(animeRow),
    episodes,
    version: await readCatalogVersion(executor),
  };
}

export async function getCatalogVersion(executor: ReadExecutor): Promise<number> {
  return readCatalogVersion(executor);
}

function assertPlaybackToken(token: string): void {
  const expected = process.env.YASHUB_PLAYBACK_TOKEN;
  if (!expected || token !== expected) throw new Error("Unauthorized");
}

export async function playbackGetStream(
  executor: ReadExecutor,
  args: { token: string; streamId: string },
): Promise<PlaybackStream | null> {
  assertPlaybackToken(args.token);

  const result = await executor.execute({
    sql: `SELECT s.id, s.episode_id, s.anime_id, s.media_url, s.embed_url,
                 s.playback_mode, s.media_type, s.headers, s.quality, s.server,
                 s.verified_at, s.expires_at, s.stale_at,
                 a.id AS anime_exists, a.content_policy AS anime_content_policy
          FROM streams s
          LEFT JOIN anime a ON a.id = s.anime_id
          WHERE s.id = ?`,
    args: [args.streamId],
  });
  const row = result.rows[0];
  if (!row) return null;
  if (row.stale_at !== null) return null;
  if (!row.anime_exists) return null;
  if (row.anime_content_policy === "blocked") return null;
  if (!row.embed_url && Number(row.expires_at) <= Date.now()) return null;

  return {
    streamId: String(row.id),
    episodeId: String(row.episode_id),
    animeId: String(row.anime_id),
    mediaUrl: String(row.media_url ?? ""),
    embedUrl: row.embed_url ? String(row.embed_url) : undefined,
    playbackMode: String(row.playback_mode ?? "direct") as
      | "direct"
      | "embed",
    mediaType: String(row.media_type) as "mp4" | "hls",
    headers: parseHeaders(row.headers),
    quality: String(row.quality),
    server: String(row.server),
    verifiedAt: Number(row.verified_at),
    expiresAt: Number(row.expires_at),
  };
}

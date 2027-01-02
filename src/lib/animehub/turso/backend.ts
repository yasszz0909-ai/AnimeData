import { randomUUID } from "node:crypto";

import type {
  InStatement,
  ResultSet,
  Transaction,
} from "@libsql/client";

import { classifyContentPolicy } from "../content-policy";
import { asciiSlug, cleanText } from "../text";

export type JobType = "discover" | "detail" | "verify";
export type JobStatus = "QUEUED" | "RUNNING" | "DONE" | "RETRY" | "FAILED";
export type SourceStatus = "ONGOING" | "COMPLETED" | "UPCOMING";
export type PublicationStatus = "HIDDEN" | "COMING_SOON" | "PLAYABLE";

export interface ClaimedJob {
  id: string;
  type: JobType;
  sourceKey: string;
  payload: Record<string, unknown>;
  attempts: number;
}

export interface DiscoveredAnime {
  sourceAnimeKey: string;
  sourceUrl: string;
  title: string;
  posterUrl?: string;
  sourceStatus: SourceStatus;
  latestEpisodeLabel?: string;
}

export interface SourceEpisode {
  sourceEpisodeKey: string;
  sourceUrl: string;
  title: string;
  number: number;
  kind: "regular" | "special";
}

export interface AnimeDetailInput {
  sourceKey: string;
  sourceAnimeKey: string;
  sourceUrl: string;
  title: string;
  alternativeTitle?: string;
  synopsis?: string;
  posterUrl?: string;
  type?: string;
  year?: number;
  totalEpisodes?: number;
  genres: string[];
  sourceStatus: SourceStatus;
  episodes: SourceEpisode[];
  /** Job dari jalur cepat OnGoing: verify episode barunya didahulukan. */
  hot?: boolean;
}

export interface DiscoveryBatchResult {
  createdAnime: number;
  createdSources: number;
  processed: number;
}

export interface DetailResult {
  animeId: string;
  createdEpisodes: number;
  createdEpisodeSources: number;
  queuedVerifications: number;
  publicationStatus: PublicationStatus;
  blocked?: boolean;
  matchedGenre?: string;
}

export interface StreamInput {
  animeId: string;
  episodeId: string;
  sourceKey: string;
  quality: string;
  server: string;
  embedUrl?: string;
  mediaUrl: string;
  mediaType: "mp4" | "hls";
  headers: Record<string, string>;
  bytesVerified: number;
  expiresAt: number;
}

export interface EmbedStreamInput {
  animeId: string;
  episodeId: string;
  sourceKey: string;
  quality: string;
  server: string;
  embedUrl: string;
}

type QueryExecutor = {
  execute(stmt: InStatement): Promise<ResultSet>;
};

type WriteStatement = { sql: string; args: (string | number | null)[] };

function newId(prefix: string): string {
  return `${prefix}${randomUUID().replaceAll("-", "")}`;
}

function json(value: unknown, fallback: unknown): string {
  return JSON.stringify(value ?? fallback);
}

function parseObject(value: unknown): Record<string, unknown> {
  if (typeof value !== "string" || !value) return {};
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === "object"
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export function assertCollectorToken(token: string): void {
  const expected = process.env.COLLECTOR_TOKEN;
  if (!expected || token !== expected) {
    throw new Error("Unauthorized");
  }
}

async function bumpCatalogVersion(
  executor: QueryExecutor,
  now: number,
): Promise<void> {
  await executor.execute({
    sql: "UPDATE catalog_version SET version = version + 1, updated_at = ? WHERE id = 1",
    args: [now],
  });
}

/**
 * Mirrors convex/lib/publication.ts as one SQLite statement. The CTE is
 * evaluated before the update, so the publication decision sees the current
 * episode rows and the update changes publication_status atomically.
 */
async function recomputePublication(
  tx: Transaction,
  animeId: string,
  now: number,
): Promise<PublicationStatus | null> {
  const result = await tx.execute({
    sql: `WITH calc AS (
      SELECT
        CASE
          WHEN content_policy = 'blocked' THEN 'HIDDEN'
          WHEN TRIM(COALESCE(title, '')) = '' OR TRIM(COALESCE(poster_url, '')) = '' THEN 'HIDDEN'
          WHEN source_status = 'UPCOMING' AND year IS NOT NULL AND year >= CAST(strftime('%Y','now') AS INTEGER) THEN 'COMING_SOON'
          WHEN TRIM(COALESCE(type, '')) = '' THEN 'HIDDEN'
          WHEN NOT EXISTS (
            SELECT 1 FROM episodes e
            WHERE e.anime_id = anime.id AND e.is_special = 0 AND e.number IS NOT NULL
          ) THEN 'HIDDEN'
          WHEN EXISTS (
            SELECT 1 FROM episodes e
            WHERE e.anime_id = anime.id AND e.is_special = 0 AND e.number IS NOT NULL
              AND (e.number <> CAST(e.number AS INTEGER) OR e.number < 1)
          ) THEN 'HIDDEN'
          WHEN EXISTS (
            SELECT 1 FROM episodes e
            WHERE e.anime_id = anime.id AND e.is_special = 0 AND e.number IS NOT NULL
              AND e.status = 'VERIFIED'
          ) THEN 'PLAYABLE'
          ELSE 'HIDDEN'
        END AS new_status,
        (
          SELECT COUNT(*) FROM episodes e
          WHERE e.anime_id = anime.id AND e.is_special = 0 AND e.number IS NOT NULL
        ) AS regular_count,
        (
          SELECT COUNT(*) FROM episodes e
          WHERE e.anime_id = anime.id AND e.is_special = 0 AND e.number IS NOT NULL
            AND e.status = 'VERIFIED'
        ) AS verified_count
      FROM anime WHERE id = ?
    )
    UPDATE anime
    SET publication_status = (SELECT new_status FROM calc),
        regular_episode_count = (SELECT regular_count FROM calc),
        verified_episode_count = (SELECT verified_count FROM calc),
        last_verified_at = CASE
          WHEN (SELECT new_status FROM calc) = 'PLAYABLE' THEN ?
          ELSE last_verified_at
        END,
        updated_at = ?
    WHERE id = ?
    RETURNING publication_status`,
    args: [animeId, now, now, animeId],
  });

  const status = result.rows[0]?.publication_status;
  return status ? (String(status) as PublicationStatus) : null;
}

async function findOrCreateAnime(
  tx: Transaction,
  title: string,
  fallbackKey: string,
  now: number,
): Promise<{ animeId: string; created: boolean }> {
  const slug = asciiSlug(title) || fallbackKey;
  const existing = await tx.execute({
    sql: "SELECT id FROM anime WHERE canonical_key = ?",
    args: [slug],
  });
  if (existing.rows.length > 0) {
    return { animeId: String(existing.rows[0]!.id), created: false };
  }

  const animeId = newId("an");
  await tx.execute({
    sql: `INSERT INTO anime (
      id, canonical_key, slug, title, type, genres, publication_status,
      source_status, created_at, updated_at
    ) VALUES (?,?,?,?,?,?,?,?,?,?)`,
    args: [
      animeId,
      slug,
      slug,
      cleanText(title),
      "",
      "[]",
      "HIDDEN",
      "UPCOMING",
      now,
      now,
    ],
  });
  return { animeId, created: true };
}

async function ensureJob(
  executor: QueryExecutor,
  input: {
    sourceKey: string;
    type: JobType;
    dedupeKey: string;
    payload: unknown;
    nextRunAt?: number;
  },
): Promise<{ jobId: string; created: boolean }> {
  const now = Date.now();
  const jobId = newId("jb");
  const inserted = await executor.execute({
    sql: `INSERT INTO jobs (
      id, source_key, type, status, payload, dedupe_key, attempts,
      next_run_at, created_at, updated_at
    ) VALUES (?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(dedupe_key) DO NOTHING
    RETURNING id`,
    args: [
      jobId,
      input.sourceKey,
      input.type,
      "QUEUED",
      json(input.payload, {}),
      input.dedupeKey,
      0,
      input.nextRunAt ?? now,
      now,
      now,
    ],
  });
  if (inserted.rows.length > 0) {
    return { jobId: String(inserted.rows[0]!.id), created: true };
  }

  const existing = await executor.execute({
    sql: "SELECT id FROM jobs WHERE dedupe_key = ?",
    args: [input.dedupeKey],
  });
  const existingId = existing.rows[0]?.id;
  if (!existingId) {
    // The row disappeared between the failed insert and the select.
    return ensureJob(executor, input);
  }
  return { jobId: String(existingId), created: false };
}

export async function enqueueJob(
  executor: QueryExecutor,
  args: {
    token: string;
    sourceKey: string;
    type: JobType;
    dedupeKey: string;
    payload: unknown;
    nextRunAt?: number;
  },
): Promise<{ jobId: string; created: boolean }> {
  assertCollectorToken(args.token);
  return ensureJob(executor, args);
}

/**
 * Segarkan daftar episode (job detail) untuk satu judul ketika tautan episode
 * sudah mati (404). Dibatasi sekali per jendela waktu supaya tidak berputar.
 */
export async function requeueDetailForDeadLink(
  executor: QueryExecutor,
  args: { token: string; sourceKey: string; episodeId: string; windowMs?: number },
): Promise<boolean> {
  assertCollectorToken(args.token);
  const now = Date.now();
  const windowMs = args.windowMs ?? 12 * 60 * 60 * 1000;
  const result = await executor.execute({
    sql: `UPDATE jobs
        SET status = 'QUEUED', attempts = 0, next_run_at = ?, lease_owner = NULL,
            lease_until = NULL, last_error = NULL, updated_at = ?
      WHERE type = 'detail' AND source_key = ?
        AND dedupe_key = (
          SELECT 'detail:' || ? || ':' || source_anime_key
          FROM anime_sources
          WHERE anime_id = (SELECT anime_id FROM episodes WHERE id = ?)
            AND source_key = ?
          LIMIT 1
        )
        AND updated_at < ?`,
    args: [
      now,
      now,
      args.sourceKey,
      args.sourceKey,
      args.episodeId,
      args.sourceKey,
      now - windowMs,
    ],
  });
  return result.rowsAffected > 0;
}

/**
 * Jalur cepat OnGoing (hot lane).
 *
 * Tiap beberapa menit: detail anime ONGOING yang sudah DONE dikembalikan ke
 * QUEUED (diberi tanda payload.hot) dan halaman discover "ongoing" halaman 1
 * diulang, supaya episode baru ketahuan tanpa menunggu siklus penuh.
 * Dibatasi `limit` per panggilan agar tidak membanjiri antrean.
 */
export async function requeueOngoingHotLane(
  executor: QueryExecutor,
  args: {
    token: string;
    sourceKeys: string[];
    olderThanMs?: number;
    limit?: number;
  },
): Promise<{ details: number; discovers: number }> {
  assertCollectorToken(args.token);
  const now = Date.now();
  const cutoff = now - (args.olderThanMs ?? 15 * 60 * 1000);
  const limit = Math.min(Math.max(args.limit ?? 40, 1), 200);
  const sourceKeys = args.sourceKeys
    .map((sourceKey) => sourceKey.trim())
    .filter((sourceKey) => /^[a-z0-9_]+$/i.test(sourceKey));
  if (sourceKeys.length === 0) return { details: 0, discovers: 0 };
  const placeholders = sourceKeys.map(() => "?").join(",");

  const details = await executor.execute({
    sql: `UPDATE jobs
      SET status = 'QUEUED', lease_owner = NULL, lease_until = NULL,
          next_run_at = ?, payload = json_set(payload, '$.hot', 1), updated_at = ?
      WHERE id IN (
        SELECT j.id FROM jobs j
        JOIN anime_sources s
          ON s.source_key = j.source_key
         AND s.source_anime_key = json_extract(j.payload, '$.sourceAnimeKey')
        WHERE j.type = 'detail' AND j.status = 'DONE'
          AND j.source_key IN (${placeholders})
          AND UPPER(COALESCE(s.source_status, '')) = 'ONGOING'
          AND j.updated_at <= ?
        ORDER BY j.updated_at ASC
        LIMIT ?
      )`,
    args: [now, now, ...sourceKeys, cutoff, limit],
  });

  const discovers = await executor.execute({
    sql: `UPDATE jobs
      SET status = 'QUEUED', lease_owner = NULL, lease_until = NULL,
          next_run_at = ?, payload = json_set(payload, '$.hot', 1), updated_at = ?
      WHERE type = 'discover' AND status = 'DONE'
        AND dedupe_key IN (${placeholders})
        AND updated_at <= ?`,
    args: [
      now,
      now,
      ...sourceKeys.map((sourceKey) => `discover:${sourceKey}:ongoing:1`),
      cutoff,
    ],
  });

  return { details: details.rowsAffected, discovers: discovers.rowsAffected };
}

export async function latestDiscoveryPage(
  executor: QueryExecutor,
  args: { token: string; sourceKey: string; section: string },
): Promise<{ page: number; status: string } | null> {
  assertCollectorToken(args.token);
  const result = await executor.execute({
    sql: `SELECT CAST(json_extract(payload, '$.page') AS INTEGER) AS page, status
      FROM jobs
      WHERE type = 'discover' AND source_key = ?
        AND json_extract(payload, '$.section') = ?
      ORDER BY page DESC
      LIMIT 1`,
    args: [args.sourceKey, args.section],
  });
  const row = result.rows[0];
  if (!row) return null;
  return { page: Number(row.page), status: String(row.status) };
}

export async function requeueDiscoveryPage(
  executor: QueryExecutor,
  args: { token: string; sourceKey: string; section: string; page: number },
): Promise<boolean> {
  assertCollectorToken(args.token);
  const now = Date.now();
  const result = await executor.execute({
    sql: `UPDATE jobs
        SET status = 'QUEUED', attempts = 0, next_run_at = ?, lease_owner = NULL,
            lease_until = NULL, last_error = NULL, updated_at = ?
      WHERE type = 'discover' AND source_key = ?
        AND json_extract(payload, '$.section') = ?
        AND CAST(json_extract(payload, '$.page') AS INTEGER) = ?
        AND status = 'FAILED'`,
    args: [now, now, args.sourceKey, args.section, args.page],
  });
  return result.rowsAffected > 0;
}

let lastQuarantineLog = "";
// Masa percobaan (probation): 1 dari 5 klaim (20 %) tetap membuka sumber
// yang sedang dikarantina supaya pemulihannya cepat terdeteksi.
let probationCounter = 0;
const PROBATION_EVERY = 5;

/**
 * Sumber yang sedang diblokir (mayoritas kegagalan terakhir berupa 403/429)
 * tidak perlu memakan jatah klaim. Job-nya dibiarkan QUEUED; setelah jendela
 * 10 menit lewat tanpa pembaruan, sumber itu otomatis dicoba lagi.
 */
async function quarantinedSources(executor: QueryExecutor): Promise<string[]> {
  const result = await executor.execute({
    sql: `SELECT source_key,
                 COUNT(*) AS total,
                 SUM(CASE WHEN last_error LIKE '%(403)%'
                            OR last_error LIKE '%(429)%'
                            OR last_error LIKE '%fetch failed%'
                          THEN 1 ELSE 0 END) AS blocked
          FROM jobs
          WHERE status = 'QUEUED' AND attempts > 0
            AND last_error IS NOT NULL
            AND updated_at >= ?
          GROUP BY source_key
          HAVING COUNT(*) >= 30 AND blocked * 10 >= COUNT(*) * 7`,
    args: [Date.now() - 10 * 60 * 1000],
  });
  return result.rows
    .map((row) => String(row.source_key))
    .filter((sourceKey) => /^[a-z0-9_]+$/i.test(sourceKey));
}

export async function claimJobs(
  executor: QueryExecutor,
  args: {
    token: string;
    workerId: string;
    limit?: number;
    leaseMs?: number;
    sourceKeys?: string[];
    types?: string[];
  },
): Promise<ClaimedJob[]> {
  assertCollectorToken(args.token);

  const now = Date.now();
  const limit = Math.min(Math.max(args.limit ?? 5, 1), 50);
  const leaseMs = Math.min(Math.max(args.leaseMs ?? 5 * 60 * 1000, 30_000), 30 * 60 * 1000);
  const sourceKeys = args.sourceKeys
    ?.map((sourceKey) => sourceKey.trim())
    .filter(Boolean);

  // Karantina ditegakkan saat klaim. Dulu, bila sumber giliran sedang
  // dikarantina, daftar karantina dikosongkan sehingga job sumber mati tetap
  // diklaim. Sekarang 1 dari 5 klaim (masa percobaan 20 %) saja yang membuka
  // karantina; giliran lainnya mengembalikan 0 job sehingga worker pindah ke
  // sumber sehat lewat klaim cadangan.
  let quarantined = await quarantinedSources(executor);
  probationCounter = (probationCounter + 1) % PROBATION_EVERY;
  if (quarantined.length > 0 && probationCounter === 0) {
    quarantined = [];
  }
  const quarantineList = quarantined.map((sourceKey) => `'${sourceKey}'`).join(",");
  const quarantineKey = quarantined.join(",");
  if (quarantineKey !== lastQuarantineLog) {
    lastQuarantineLog = quarantineKey;
    console.log(`[claim] karantina sumber: ${quarantineKey || "tidak ada"}`);
  }
  const quarantineFilter = quarantineList
    ? ` AND source_key NOT IN (${quarantineList})`
    : "";
  const quarantineFilterJ = quarantineList
    ? ` AND j.source_key NOT IN (${quarantineList})`
    : "";

  const sourceFilter = sourceKeys?.length
    ? ` AND source_key IN (${sourceKeys.map(() => "?").join(",")})`
    : "";
  const sourceFilterJ = sourceKeys?.length
    ? ` AND j.source_key IN (${sourceKeys.map(() => "?").join(",")})`
    : "";
  const sourceArgs = sourceKeys?.length ? sourceKeys : [];
  const types = args.types
    ?.map((type) => type.trim())
    .filter(Boolean);
  const typeFilter = types?.length
    ? ` WHERE type IN (${types.map(() => "?").join(",")})`
    : "";
  const typeArgs = types?.length ? types : [];
  // Setiap cabang dibatasi lewat indeks (status, type, next_run_at) supaya
  // klaim satu job tidak memindai seluruh antrean; tanpa LIMIT per cabang,
  // ribuan job berarti ratusan juta baris terbaca dan kuota Turso habis.
  const sql = `WITH candidates AS (
    SELECT id, 0 AS priority, COALESCE(lease_until, 0) AS sort_key, type
    FROM (
      SELECT id, lease_until, type
      FROM jobs
      WHERE status = 'RUNNING' AND lease_until IS NOT NULL AND lease_until <= ?${sourceFilter}${quarantineFilter}
      ORDER BY lease_until ASC
      LIMIT ?
    )
    UNION ALL
    -- Catalog growth (detail + discovery) and making hidden titles public
    -- (verify) share the first tier so neither starves the other; verification
    -- of titles that already play is the lower tier.
    SELECT id,
           CASE WHEN json_extract(payload, '$.hot') = 1 THEN 0 ELSE 1 END AS priority,
           next_run_at AS sort_key, type
    FROM (
      SELECT id, next_run_at, type, payload
      FROM jobs
      WHERE status = 'QUEUED' AND type = 'detail' AND next_run_at <= ?${sourceFilter}${quarantineFilter}
        AND NOT EXISTS (
          SELECT 1 FROM anime_sources s
          JOIN anime a ON a.id = s.anime_id
          WHERE s.source_key = jobs.source_key
            AND s.source_anime_key = json_extract(jobs.payload, '$.sourceAnimeKey')
            AND a.publication_status = 'PLAYABLE'
            AND a.source_status = 'COMPLETED'
        )
      ORDER BY next_run_at ASC
      LIMIT ?
    )
    UNION ALL
    SELECT id,
           CASE WHEN json_extract(payload, '$.hot') = 1 THEN 0 ELSE 1 END AS priority,
           next_run_at AS sort_key, type
    FROM (
      SELECT id, next_run_at, type, payload
      FROM jobs
      WHERE status = 'QUEUED' AND type = 'discover' AND next_run_at <= ?${sourceFilter}${quarantineFilter}
      ORDER BY next_run_at ASC
      LIMIT ?
    )
    UNION ALL
    SELECT id, priority, sort_key, type
    FROM (
      -- Dedup per anime DULU, baru batasi jumlahnya. Sebelumnya LIMIT 1500
      -- dijalankan sebelum ROW_NUMBER(), sehingga satu anime dengan banyak
      -- episode bisa menghabiskan seluruh kuota dan hanya ~140 anime yang
      -- benar-benar maju per putaran worker.
      SELECT v.id, v.priority,
             -- Judul yang tinggal kurang satu episode lagi lengkap mendapat
             -- giliran lebih dulu (C2). Nilai sort_key tetap numerik.
             (
               CASE
                 WHEN v.regular_count > 0 AND v.verified_count >= v.regular_count - 1
                 THEN 0 ELSE 1
               END * 1.0e15
             ) + v.sort_key AS sort_key,
             v.type
      FROM (
        SELECT j.id AS id,
               CASE
                 WHEN json_extract(j.payload, '$.hot') = 1 THEN 0
                 WHEN j.publication_status = 'PLAYABLE' THEN 2
                 ELSE 1
               END AS priority,
               j.next_run_at AS sort_key,
               j.type AS type,
               j.verified_count AS verified_count,
               j.regular_count AS regular_count,
               j.anime_id AS anime_id,
               ROW_NUMBER() OVER (
                 PARTITION BY j.anime_id
                 -- Episode paling awal lebih dulu: satu episode terverifikasi
                 -- sudah membuat judul PLAYABLE, jadi jangan mulai dari
                 -- episode tengah yang tidak menguntungkan bila sukses.
                 ORDER BY COALESCE(j.episode_number, 1.0e9) ASC,
                          j.next_run_at ASC, j.id ASC
               ) AS rn
        FROM (
          SELECT j.id, j.next_run_at, j.type, j.payload,
                 a.publication_status AS publication_status,
                 COALESCE(a.verified_episode_count, 0) AS verified_count,
                 COALESCE(a.regular_episode_count, 0) AS regular_count,
                 json_extract(j.payload, '$.animeId') AS anime_id,
                 ep.number AS episode_number
          FROM jobs j
          LEFT JOIN anime a ON a.id = json_extract(j.payload, '$.animeId')
          LEFT JOIN episodes ep ON ep.id = json_extract(j.payload, '$.episodeId')
          WHERE j.status = 'QUEUED' AND j.type = 'verify' AND j.next_run_at <= ?${sourceFilterJ}${quarantineFilterJ}
            -- Anime HIDDEN tanpa poster/tipe belum mungkin tampil walau
            -- episodenya terverifikasi; jangan buang kuota verify untuk itu.
            AND (
              COALESCE(a.publication_status, '') <> 'HIDDEN'
              OR (
                TRIM(COALESCE(a.title, '')) <> ''
                AND TRIM(COALESCE(a.poster_url, '')) <> ''
                AND TRIM(COALESCE(a.type, '')) <> ''
              )
            )
        ) j
      ) v
      WHERE v.rn = 1
        AND NOT EXISTS (
          SELECT 1 FROM jobs r
          WHERE r.status = 'RUNNING' AND r.type = 'verify'
            AND json_extract(r.payload, '$.animeId') = v.anime_id
        )
      ORDER BY v.priority ASC,
               CASE
                 WHEN v.regular_count > 0 AND v.verified_count >= v.regular_count - 1
                 THEN 0 ELSE 1
               END ASC,
               v.sort_key ASC, v.id ASC
      LIMIT 1500
    ) z
  ), picked AS (
    SELECT id FROM candidates${typeFilter}
    ORDER BY priority ASC, sort_key ASC, id ASC
    LIMIT ?
  )
  UPDATE jobs
  SET status = 'RUNNING',
      attempts = attempts + 1,
      lease_owner = ?,
      lease_until = ?,
      updated_at = ?
  WHERE id IN (SELECT id FROM picked)
  RETURNING id, source_key, type, payload, attempts`;

  const result = await executor.execute({
    sql,
    args: [
      now,
      ...sourceArgs,
      limit,
      now,
      ...sourceArgs,
      limit,
      now,
      ...sourceArgs,
      limit,
      now,
      ...sourceArgs,
      ...typeArgs,
      limit,
      args.workerId,
      now + leaseMs,
      now,
    ],
  });

  return result.rows.map((row) => ({
    id: String(row.id),
    type: String(row.type) as JobType,
    sourceKey: String(row.source_key),
    payload: parseObject(String(row.payload ?? "{}")),
    attempts: Number(row.attempts ?? 0),
  }));
}

export async function completeJob(
  executor: QueryExecutor,
  args: {
    token: string;
    jobId: string;
    status: "DONE" | "QUEUED" | "FAILED";
    nextRunAt?: number;
    lastError?: string;
  },
): Promise<null> {
  assertCollectorToken(args.token);

  const result = await executor.execute({
    sql: `UPDATE jobs
          SET status = ?,
              next_run_at = COALESCE(?, next_run_at),
              last_error = ?,
              lease_owner = NULL,
              lease_until = NULL,
              updated_at = ?
          WHERE id = ?`,
    args: [
      args.status,
      args.nextRunAt ?? null,
      args.lastError ?? null,
      Date.now(),
      args.jobId,
    ],
  });
  if (result.rowsAffected === 0) {
    throw new Error("Job tidak ditemukan");
  }
  return null;
}

export async function requeueFailedVerifications(
  executor: QueryExecutor,
  args: {
    token: string;
    olderThanMs?: number;
    sourceKeys?: string[];
    types?: JobType[];
    /** Berapa kali job boleh diantrekan ulang sebelum dikarantina permanen. */
    maxRequeues?: number;
  },
): Promise<{ requeued: number }> {
  assertCollectorToken(args.token);

  const now = Date.now();
  const cutoff = now - Math.max(args.olderThanMs ?? 0, 0);
  const maxRequeues = Math.max(0, args.maxRequeues ?? 3);

  if (args.sourceKeys && args.sourceKeys.length === 0) {
    return { requeued: 0 };
  }

  const types = args.types && args.types.length > 0 ? args.types : (["verify"] as JobType[]);
  const allowed = args.sourceKeys
    ? new Set(args.sourceKeys.map((value) => value.toLowerCase()))
    : null;
  const placeholders = allowed ? [...allowed].map(() => "?").join(",") : "";
  const typePlaceholders = types.map(() => "?").join(",");
  // Job yang sudah diantrekan ulang sebanyak batasnya tidak pernah kembali
  // ke antrean: kandidat dead-letter (mis. sumber yang memblokir permanen).
  const result = await executor.execute({
    sql: `UPDATE jobs
          SET status = 'QUEUED',
              attempts = 0,
              requeue_count = COALESCE(requeue_count, 0) + 1,
              next_run_at = ?,
              updated_at = ?
          WHERE status = 'FAILED' AND type IN (${typePlaceholders})
            AND COALESCE(requeue_count, 0) < ?
            AND updated_at <= ?
          ${allowed ? `AND LOWER(source_key) IN (${placeholders})` : ""}`,
    args: [
      now,
      now,
      ...types,
      maxRequeues,
      cutoff,
      ...(allowed ? [...allowed] : []),
    ],
  });
  return { requeued: result.rowsAffected };
}

export async function upsertDiscoveryBatch(
  tx: Transaction,
  args: {
    token: string;
    sourceKey: string;
    items: DiscoveredAnime[];
  },
): Promise<DiscoveryBatchResult> {
  assertCollectorToken(args.token);

  const now = Date.now();
  let createdAnime = 0;
  let createdSources = 0;
  const touchedAnime = new Set<string>();

  for (const item of args.items) {
    const title = cleanText(item.title);
    if (!title) continue;

    const found = await findOrCreateAnime(
      tx,
      title,
      `${args.sourceKey}-${item.sourceAnimeKey}`,
      now,
    );
    if (found.created) createdAnime += 1;

    await tx.execute({
      sql: `UPDATE anime
            SET title = ?, poster_url = ?, source_status = ?, updated_at = ?
            WHERE id = ?`,
      args: [
        title,
        item.posterUrl?.trim() || null,
        item.sourceStatus,
        now,
        found.animeId,
      ],
    });

    const sourceLink = await tx.execute({
      sql: `SELECT id FROM anime_sources
            WHERE source_key = ? AND source_anime_key = ?`,
      args: [args.sourceKey, item.sourceAnimeKey],
    });

    if (sourceLink.rows.length > 0) {
      await tx.execute({
        sql: `UPDATE anime_sources
              SET page_url = ?, source_status = ?, last_seen_at = ?, updated_at = ?
              WHERE id = ?`,
        args: [
          item.sourceUrl,
          item.sourceStatus,
          now,
          now,
          String(sourceLink.rows[0]!.id),
        ],
      });
    } else {
      await tx.execute({
        sql: `INSERT INTO anime_sources (
          id, anime_id, source_key, source_anime_key, page_url, source_status,
          last_seen_at, created_at, updated_at
        ) VALUES (?,?,?,?,?,?,?,?,?)`,
        args: [
          newId("as"),
          found.animeId,
          args.sourceKey,
          item.sourceAnimeKey,
          item.sourceUrl,
          item.sourceStatus,
          now,
          now,
          now,
        ],
      });
      createdSources += 1;
    }

    await ensureJob(tx, {
      sourceKey: args.sourceKey,
      type: "detail",
      dedupeKey: `detail:${args.sourceKey}:${item.sourceAnimeKey}`,
      payload: {
        sourceAnimeKey: item.sourceAnimeKey,
        sourceUrl: item.sourceUrl,
        fallbackStatus: item.sourceStatus,
      },
      nextRunAt: now,
    });

    touchedAnime.add(found.animeId);
  }

  for (const animeId of touchedAnime) {
    await recomputePublication(tx, animeId, now);
  }
  await bumpCatalogVersion(tx, now);

  return { createdAnime, createdSources, processed: args.items.length };
}

function selectChunks<T>(values: T[], size = 500): T[][] {
  const chunks: T[][] = [];
  for (let index = 0; index < values.length; index += size) {
    chunks.push(values.slice(index, index + size));
  }
  return chunks;
}

export async function applyAnimeDetail(
  tx: Transaction,
  args: AnimeDetailInput & { token: string },
): Promise<DetailResult> {
  assertCollectorToken(args.token);

  const now = Date.now();
  const title = cleanText(args.title);
  if (!title) throw new Error("Judul anime kosong");

  const sourceLink = await tx.execute({
    sql: "SELECT id, anime_id FROM anime_sources WHERE source_key = ? AND source_anime_key = ?",
    args: [args.sourceKey, args.sourceAnimeKey],
  });

  let animeId: string;
  let sourceLinkId: string | null = null;
  if (sourceLink.rows.length > 0) {
    animeId = String(sourceLink.rows[0]!.anime_id);
    sourceLinkId = String(sourceLink.rows[0]!.id);
  } else {
    const found = await findOrCreateAnime(
      tx,
      title,
      `${args.sourceKey}-${args.sourceAnimeKey}`,
      now,
    );
    animeId = found.animeId;

    const insertedId = newId("as");
    await tx.execute({
      sql: `INSERT INTO anime_sources (
        id, anime_id, source_key, source_anime_key, page_url, source_status,
        total_episodes, last_seen_at, created_at, updated_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?)`,
      args: [
        insertedId,
        animeId,
        args.sourceKey,
        args.sourceAnimeKey,
        args.sourceUrl,
        args.sourceStatus,
        args.totalEpisodes ?? null,
        now,
        now,
        now,
      ],
    });
  }

  const genres = Array.from(new Set(args.genres.map(cleanText).filter(Boolean)));
  const policy = classifyContentPolicy({ title, genres });
  if (policy.blocked) {
    await tx.execute({
      sql: `UPDATE anime
            SET publication_status = 'HIDDEN', content_policy = 'blocked',
                content_policy_reason = ?, content_policy_at = ?,
                source_status = ?, updated_at = ?
            WHERE id = ?`,
      args: [policy.reason ?? null, now, args.sourceStatus, now, animeId],
    });
    await bumpCatalogVersion(tx, now);
    return {
      animeId,
      createdEpisodes: 0,
      createdEpisodeSources: 0,
      queuedVerifications: 0,
      publicationStatus: "HIDDEN",
      blocked: true,
      matchedGenre: policy.matchedGenre,
    };
  }

  let preserveMetadata = false;
  if (args.sourceKey === "samehadaku") {
    const others = await tx.execute({
      sql: "SELECT COUNT(*) AS count FROM anime_sources WHERE anime_id = ? AND source_key <> 'samehadaku'",
      args: [animeId],
    });
    preserveMetadata = Number(others.rows[0]?.count ?? 0) > 0;
  }

  const incomingType = args.type?.trim() || "";
  const genresJson = json(genres, []);
  const animeSet = [
    "type = CASE WHEN ? <> '' THEN ? ELSE type END",
    "year = COALESCE(?, year)",
    "total_episodes = COALESCE(?, total_episodes)",
    "genres = CASE WHEN ? <> '[]' THEN ? ELSE genres END",
    "source_status = ?",
    "content_policy = NULL",
    "content_policy_reason = NULL",
    "content_policy_at = NULL",
    "updated_at = ?",
  ];
  const animeArgs: (string | number | null)[] = [
    incomingType,
    incomingType,
    args.year ?? null,
    args.totalEpisodes ?? null,
    genresJson,
    genresJson,
    args.sourceStatus,
    now,
  ];
  if (!preserveMetadata) {
    // Sumber dengan metadata tipis (mis. Animeindo tanpa tipe) tidak boleh
    // mengosongkan metadata yang sudah benar dari sumber lain.
    const incomingAlt = args.alternativeTitle?.trim() || "";
    const incomingSynopsis = args.synopsis?.trim() || "";
    const incomingPoster = args.posterUrl?.trim() || "";
    animeSet.unshift(
      "title = CASE WHEN ? <> '' THEN ? ELSE title END",
      "title_alt = CASE WHEN ? <> '' THEN ? ELSE title_alt END",
      "synopsis = CASE WHEN ? <> '' THEN ? ELSE synopsis END",
      "poster_url = CASE WHEN ? <> '' THEN ? ELSE poster_url END",
    );
    animeArgs.unshift(
      title,
      title,
      incomingAlt,
      incomingAlt,
      incomingSynopsis,
      incomingSynopsis,
      incomingPoster,
      incomingPoster,
    );
  }

  const existingEpisodes = await tx.execute({
    sql: "SELECT id, episode_key, status FROM episodes WHERE anime_id = ?",
    args: [animeId],
  });
  const episodeMap = new Map<string, { id: string; status: string }>();
  for (const row of existingEpisodes.rows) {
    episodeMap.set(String(row.episode_key), {
      id: String(row.id),
      status: String(row.status),
    });
  }

  const sourceEpisodeKeys = args.episodes.map((episode) => episode.sourceEpisodeKey);
  const sourceMap = new Map<string, { id: string; episodeId: string }>();
  for (const chunk of selectChunks(sourceEpisodeKeys)) {
    const placeholders = chunk.map(() => "?").join(",");
    const existingSources = await tx.execute({
      sql: `SELECT id, episode_id, source_episode_key
            FROM episode_sources
            WHERE source_key = ? AND source_episode_key IN (${placeholders})`,
      args: [args.sourceKey, ...chunk],
    });
    for (const row of existingSources.rows) {
      sourceMap.set(String(row.source_episode_key), {
        id: String(row.id),
        episodeId: String(row.episode_id),
      });
    }
  }

  const statements: WriteStatement[] = [];
  const push = (sql: string, args: (string | number | null)[]) => {
    statements.push({ sql, args });
    return statements.length - 1;
  };

  push(`UPDATE anime SET ${animeSet.join(", ")} WHERE id = ?`, [
    ...animeArgs,
    animeId,
  ]);

  if (sourceLinkId) {
    push(
      `UPDATE anime_sources
       SET page_url = ?, source_status = ?, total_episodes = ?,
           last_seen_at = ?, updated_at = ?
       WHERE id = ?`,
      [
        args.sourceUrl,
        args.sourceStatus,
        args.totalEpisodes ?? null,
        now,
        now,
        sourceLinkId,
      ],
    );
  }

  let createdEpisodes = 0;
  let createdEpisodeSources = 0;
  const verifyJobIndexes: number[] = [];

  for (const episode of args.episodes) {
    const episodeKey =
      episode.kind === "special"
        ? `s:${episode.sourceEpisodeKey}`
        : `e:${episode.number}`;
    const existingEpisode = episodeMap.get(episodeKey);
    let episodeId: string;
    let episodeStatus: string;

    if (existingEpisode) {
      episodeId = existingEpisode.id;
      episodeStatus = existingEpisode.status;
      push(
        `UPDATE episodes
         SET title = ?, number = ?, is_special = ?, updated_at = ?
         WHERE id = ?`,
        [
          cleanText(episode.title),
          episode.number,
          episode.kind === "special" ? 1 : 0,
          now,
          episodeId,
        ],
      );
    } else {
      episodeId = newId("ep");
      episodeStatus = "PENDING";
      push(
        `INSERT INTO episodes (
          id, anime_id, episode_key, number, title, is_special, status,
          created_at, updated_at
        ) VALUES (?,?,?,?,?,?,?,?,?)`,
        [
          episodeId,
          animeId,
          episodeKey,
          episode.number,
          cleanText(episode.title),
          episode.kind === "special" ? 1 : 0,
          "PENDING",
          now,
          now,
        ],
      );
      episodeMap.set(episodeKey, { id: episodeId, status: "PENDING" });
      createdEpisodes += 1;
    }

    const existingSource = sourceMap.get(episode.sourceEpisodeKey);
    if (existingSource) {
      push(
        `UPDATE episode_sources
         SET episode_id = ?, page_url = ?, last_seen_at = ?, updated_at = ?
         WHERE id = ?`,
        [episodeId, episode.sourceUrl, now, now, existingSource.id],
      );
      continue;
    }

    const episodeSourceId = newId("es");
    push(
      `INSERT INTO episode_sources (
        id, episode_id, anime_id, source_key, source_episode_key, page_url,
        last_seen_at, created_at, updated_at
      ) VALUES (?,?,?,?,?,?,?,?,?)`,
      [
        episodeSourceId,
        episodeId,
        animeId,
        args.sourceKey,
        episode.sourceEpisodeKey,
        episode.sourceUrl,
        now,
        now,
        now,
      ],
    );
    sourceMap.set(episode.sourceEpisodeKey, {
      id: episodeSourceId,
      episodeId,
    });
    createdEpisodeSources += 1;

    if (episodeStatus !== "VERIFIED") {
      const jobId = newId("jb");
      const index = push(
        `INSERT INTO jobs (
          id, source_key, type, status, payload, dedupe_key, attempts,
          next_run_at, created_at, updated_at
        ) VALUES (?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(dedupe_key) DO NOTHING
        RETURNING id`,
        [
          jobId,
          args.sourceKey,
          "verify",
          "QUEUED",
          json(
            {
              animeId,
              episodeId,
              episodeSourceId,
              sourceEpisodeUrl: episode.sourceUrl,
              hot: args.hot === true,
            },
            {},
          ),
          `verify:${args.sourceKey}:${episode.sourceEpisodeKey}`,
          0,
          now,
          now,
          now,
        ],
      );
      verifyJobIndexes.push(index);
    }
  }

  const recomputeIndex = push(
    `WITH calc AS (
      SELECT
        CASE
          WHEN content_policy = 'blocked' THEN 'HIDDEN'
          WHEN TRIM(COALESCE(title, '')) = '' OR TRIM(COALESCE(poster_url, '')) = '' THEN 'HIDDEN'
          WHEN source_status = 'UPCOMING' AND year IS NOT NULL AND year >= CAST(strftime('%Y','now') AS INTEGER) THEN 'COMING_SOON'
          WHEN TRIM(COALESCE(type, '')) = '' THEN 'HIDDEN'
          WHEN NOT EXISTS (
            SELECT 1 FROM episodes e
            WHERE e.anime_id = anime.id AND e.is_special = 0 AND e.number IS NOT NULL
          ) THEN 'HIDDEN'
          WHEN EXISTS (
            SELECT 1 FROM episodes e
            WHERE e.anime_id = anime.id AND e.is_special = 0 AND e.number IS NOT NULL
              AND (e.number <> CAST(e.number AS INTEGER) OR e.number < 1)
          ) THEN 'HIDDEN'
          WHEN EXISTS (
            SELECT 1 FROM episodes e
            WHERE e.anime_id = anime.id AND e.is_special = 0 AND e.number IS NOT NULL
              AND e.status = 'VERIFIED'
          ) THEN 'PLAYABLE'
          ELSE 'HIDDEN'
        END AS new_status,
        (
          SELECT COUNT(*) FROM episodes e
          WHERE e.anime_id = anime.id AND e.is_special = 0 AND e.number IS NOT NULL
        ) AS regular_count,
        (
          SELECT COUNT(*) FROM episodes e
          WHERE e.anime_id = anime.id AND e.is_special = 0 AND e.number IS NOT NULL
            AND e.status = 'VERIFIED'
        ) AS verified_count
      FROM anime WHERE id = ?
    )
    UPDATE anime
    SET publication_status = (SELECT new_status FROM calc),
        regular_episode_count = (SELECT regular_count FROM calc),
        verified_episode_count = (SELECT verified_count FROM calc),
        last_verified_at = CASE
          WHEN (SELECT new_status FROM calc) = 'PLAYABLE' THEN ?
          ELSE last_verified_at
        END,
        updated_at = ?
    WHERE id = ?
    RETURNING publication_status`,
    [animeId, now, now, animeId],
  );

  push(
    "UPDATE catalog_version SET version = version + 1, updated_at = ? WHERE id = 1",
    [now],
  );

  const results = await tx.batch(statements);
  const queuedVerifications = verifyJobIndexes.filter(
    (index) => (results[index]?.rows.length ?? 0) > 0,
  ).length;
  const publicationStatus =
    (results[recomputeIndex]?.rows[0]?.publication_status as
      | PublicationStatus
      | undefined) ?? "HIDDEN";

  return {
    animeId,
    createdEpisodes,
    createdEpisodeSources,
    queuedVerifications,
    publicationStatus,
  };
}

async function episodeAnimeRow(
  executor: QueryExecutor,
  episodeId: string,
) {
  const result = await executor.execute({
    sql: `SELECT e.anime_id AS episode_anime_id,
                 a.id AS anime_id,
                 a.content_policy AS content_policy
          FROM episodes e
          LEFT JOIN anime a ON a.id = e.anime_id
          WHERE e.id = ?`,
    args: [episodeId],
  });
  return result.rows[0];
}

function publicationFromResult(result: ResultSet | undefined): PublicationStatus {
  const value = result?.rows[0]?.publication_status;
  return (value ? String(value) : "HIDDEN") as PublicationStatus;
}

function recomputeStatement(animeId: string, now: number): WriteStatement {
  return {
    sql: `WITH calc AS (
      SELECT
        CASE
          WHEN content_policy = 'blocked' THEN 'HIDDEN'
          WHEN TRIM(COALESCE(title, '')) = '' OR TRIM(COALESCE(poster_url, '')) = '' THEN 'HIDDEN'
          WHEN source_status = 'UPCOMING' AND year IS NOT NULL AND year >= CAST(strftime('%Y','now') AS INTEGER) THEN 'COMING_SOON'
          WHEN TRIM(COALESCE(type, '')) = '' THEN 'HIDDEN'
          WHEN NOT EXISTS (
            SELECT 1 FROM episodes e
            WHERE e.anime_id = anime.id AND e.is_special = 0 AND e.number IS NOT NULL
          ) THEN 'HIDDEN'
          WHEN EXISTS (
            SELECT 1 FROM episodes e
            WHERE e.anime_id = anime.id AND e.is_special = 0 AND e.number IS NOT NULL
              AND (e.number <> CAST(e.number AS INTEGER) OR e.number < 1)
          ) THEN 'HIDDEN'
          WHEN EXISTS (
            SELECT 1 FROM episodes e
            WHERE e.anime_id = anime.id AND e.is_special = 0 AND e.number IS NOT NULL
              AND e.status = 'VERIFIED'
          ) THEN 'PLAYABLE'
          ELSE 'HIDDEN'
        END AS new_status,
        (
          SELECT COUNT(*) FROM episodes e
          WHERE e.anime_id = anime.id AND e.is_special = 0 AND e.number IS NOT NULL
        ) AS regular_count,
        (
          SELECT COUNT(*) FROM episodes e
          WHERE e.anime_id = anime.id AND e.is_special = 0 AND e.number IS NOT NULL
            AND e.status = 'VERIFIED'
        ) AS verified_count
      FROM anime WHERE id = ?
    )
    UPDATE anime
    SET publication_status = (SELECT new_status FROM calc),
        regular_episode_count = (SELECT regular_count FROM calc),
        verified_episode_count = (SELECT verified_count FROM calc),
        last_verified_at = CASE
          WHEN (SELECT new_status FROM calc) = 'PLAYABLE' THEN ?
          ELSE last_verified_at
        END,
        updated_at = ?
    WHERE id = ?
    RETURNING publication_status`,
    args: [animeId, now, now, animeId],
  };
}

export async function saveStream(
  tx: Transaction,
  args: StreamInput & { token: string },
): Promise<{ publicationStatus: PublicationStatus; blocked?: boolean }> {
  assertCollectorToken(args.token);

  const episode = await episodeAnimeRow(tx, args.episodeId);
  if (!episode || String(episode.episode_anime_id) !== args.animeId) {
    throw new Error("Episode tidak cocok dengan anime");
  }
  if (!episode.anime_id || episode.content_policy === "blocked") {
    return { publicationStatus: "HIDDEN", blocked: true };
  }

  const now = Date.now();
  const statements: WriteStatement[] = [
    {
      sql: "UPDATE streams SET stale_at = ? WHERE episode_id = ? AND source_key = ? AND stale_at IS NULL",
      args: [now, args.episodeId, args.sourceKey],
    },
    {
      sql: `INSERT INTO streams (
        id, episode_id, anime_id, source_key, quality, server, embed_url,
        media_url, media_type, playback_mode, headers, bytes_verified,
        verified_at, expires_at, created_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      args: [
        newId("st"),
        args.episodeId,
        args.animeId,
        args.sourceKey,
        args.quality,
        args.server,
        args.embedUrl ?? null,
        args.mediaUrl,
        args.mediaType,
        "direct",
        json(args.headers, {}),
        args.bytesVerified,
        now,
        args.expiresAt,
        now,
      ],
    },
    {
      sql: `UPDATE episodes
            SET status = 'VERIFIED', verified_at = ?,
                next_verification_at = NULL, last_error = NULL, updated_at = ?
            WHERE id = ?`,
      args: [now, now, args.episodeId],
    },
  ];
  const recomputeIndex = statements.length;
  statements.push(recomputeStatement(args.animeId, now));
  const results = await tx.batch(statements);
  await bumpCatalogVersion(tx, now);

  return {
    publicationStatus: publicationFromResult(results[recomputeIndex]),
  };
}

export async function saveEmbedStream(
  tx: Transaction,
  args: EmbedStreamInput & { token: string },
): Promise<{
  publicationStatus: PublicationStatus;
  playbackMode?: "embed";
  blocked?: boolean;
}> {
  assertCollectorToken(args.token);

  const episode = await episodeAnimeRow(tx, args.episodeId);
  if (!episode || String(episode.episode_anime_id) !== args.animeId) {
    throw new Error("Episode tidak cocok dengan anime");
  }
  if (!episode.anime_id || episode.content_policy === "blocked") {
    return { publicationStatus: "HIDDEN", blocked: true };
  }

  let parsedEmbed: URL;
  try {
    parsedEmbed = new URL(args.embedUrl);
  } catch {
    throw new Error("URL embed tidak valid");
  }
  if (parsedEmbed.protocol !== "https:") {
    throw new Error("URL embed harus menggunakan HTTPS");
  }

  const now = Date.now();
  const statements: WriteStatement[] = [
    {
      sql: "UPDATE streams SET stale_at = ? WHERE episode_id = ? AND source_key = ? AND stale_at IS NULL",
      args: [now, args.episodeId, args.sourceKey],
    },
    {
      sql: `INSERT INTO streams (
        id, episode_id, anime_id, source_key, quality, server, embed_url,
        media_url, media_type, playback_mode, headers, bytes_verified,
        verified_at, expires_at, created_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      args: [
        newId("st"),
        args.episodeId,
        args.animeId,
        args.sourceKey,
        args.quality,
        args.server,
        args.embedUrl,
        "",
        "mp4",
        "embed",
        "{}",
        0,
        now,
        now,
        now,
      ],
    },
    {
      sql: `UPDATE episodes
            SET status = 'VERIFIED', verified_at = ?,
                next_verification_at = NULL, last_error = NULL, updated_at = ?
            WHERE id = ?`,
      args: [now, now, args.episodeId],
    },
  ];
  const recomputeIndex = statements.length;
  statements.push(recomputeStatement(args.animeId, now));
  const results = await tx.batch(statements);
  await bumpCatalogVersion(tx, now);

  return {
    publicationStatus: publicationFromResult(results[recomputeIndex]),
    playbackMode: "embed",
  };
}

export async function markVerificationFailure(
  executor: QueryExecutor,
  args: {
    token: string;
    episodeId: string;
    error: string;
    nextVerificationAt: number;
  },
): Promise<null> {
  assertCollectorToken(args.token);

  await executor.execute({
    sql: `UPDATE episodes
          SET status = 'PENDING', last_error = ?, next_verification_at = ?, updated_at = ?
          WHERE id = ? AND status <> 'VERIFIED'`,
    args: [args.error.slice(0, 500), args.nextVerificationAt, Date.now(), args.episodeId],
  });
  return null;
}

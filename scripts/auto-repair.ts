/**
 * AnimeData rule-based auto repair.
 *
 * Usage:
 *   npx tsx scripts/auto-repair.ts                        # dry-run (default)
 *   npx tsx scripts/auto-repair.ts --apply --limit=50     # apply perbaikan aman
 *   npx tsx scripts/auto-repair.ts --apply --allow-destructive
 *
 * Kategori destruktif (hapus duplikat/yatim) hanya berjalan bila
 * `--allow-destructive` diberikan secara manual.
 *
 * Env:
 *   REPAIR_LIMIT       batas perubahan per kategori per run (default 50)
 *   REPAIR_CATEGORY    filter kategori (dipisah koma), opsional
 *   WORKER_MAX_ATTEMPTS default 8
 */
import { randomBytes } from "node:crypto";
import { appendFile, mkdir, writeFile } from "node:fs/promises";

import type { Client } from "@libsql/client";

import { createAnimeHubTursoClient } from "../src/lib/animehub/turso/client";
import { ensureTursoSchema } from "../src/lib/animehub/turso/schema";
import { scanAnomalies } from "./lib/doctor";

const apply = process.argv.includes("--apply");
const allowDestructive = process.argv.includes("--allow-destructive");

function argValue(name: string): string | null {
  const withEquals = process.argv.find((arg) => arg.startsWith(`--${name}=`));
  if (withEquals) return withEquals.slice(name.length + 3);
  const index = process.argv.indexOf(`--${name}`);
  if (index >= 0 && index + 1 < process.argv.length) return process.argv[index + 1];
  return null;
}

const limit = Math.max(1, Number(argValue("limit") ?? process.env.REPAIR_LIMIT ?? 50));
const categoryFilter = (argValue("category") ?? process.env.REPAIR_CATEGORY ?? "")
  .split(",")
  .map((value) => value.trim())
  .filter(Boolean);

const dayKey = new Date().toISOString().slice(0, 10);
const runId = `rp${randomBytes(8).toString("hex")}`;

type Outcome = { attempted: number; applied: number; skipped: number; notes: string[] };
const outcomes = new Map<string, Outcome>();

function outcome(category: string): Outcome {
  let value = outcomes.get(category);
  if (!value) {
    value = { attempted: 0, applied: 0, skipped: 0, notes: [] };
    outcomes.set(category, value);
  }
  return value;
}

function newJobId(): string {
  return `jb${randomBytes(12).toString("hex")}`;
}

async function logEvent(
  client: Client,
  category: string,
  action: string,
  target: string,
  detail: string | null,
): Promise<void> {
  const dedupeKey = `repair:${dayKey}:${category}:${action}:${target}`;
  await client.execute({
    sql: `INSERT OR IGNORE INTO repair_events
            (id, run_id, created_at, category, action, target, detail, dedupe_key)
          VALUES (?,?,?,?,?,?,?,?)`,
    args: [
      `re${randomBytes(10).toString("hex")}`,
      runId,
      Date.now(),
      category,
      action,
      target,
      detail,
      dedupeKey,
    ],
  });
}

/** Enqueue job verify untuk stream direct yang kedaluwarsa. */
async function repairExpiredStreams(client: Client, max: number): Promise<void> {
  const category = "expired_direct_streams";
  const out = outcome(category);
  const now = Date.now();

  const rows = await client.execute({
    sql: `SELECT s.episode_id, s.anime_id, s.source_key, MIN(s.expires_at) AS expires_at,
                 a.slug, e.episode_key
          FROM streams s
          JOIN anime a ON a.id = s.anime_id
          JOIN episodes e ON e.id = s.episode_id
          WHERE s.stale_at IS NULL
            AND s.playback_mode = 'direct'
            AND s.expires_at <= ?
            AND s.embed_url IS NULL
            AND a.publication_status = 'PLAYABLE'
            AND COALESCE(a.content_policy, 'allowed') <> 'blocked'
          GROUP BY s.episode_id, s.source_key, s.anime_id, a.slug, e.episode_key
          ORDER BY expires_at ASC
          LIMIT ?`,
    args: [now, max],
  });

  const pairs = rows.rows.map((row) => ({
    episodeId: String(row.episode_id),
    animeId: String(row.anime_id),
    episodeKey: String(row.episode_key),
    sourceKey: String(row.source_key),
    slug: String(row.slug),
  }));
  out.attempted = pairs.length;

  const pageUrls = new Map<string, string>();
  const episodeIds = [...new Set(pairs.map((pair) => pair.episodeId))];
  for (let index = 0; index < episodeIds.length; index += 200) {
    const batch = episodeIds.slice(index, index + 200);
    const placeholders = batch.map(() => "?").join(",");
    const result = await client.execute({
      sql: `SELECT episode_id, source_key, page_url FROM episode_sources
            WHERE episode_id IN (${placeholders}) ORDER BY last_seen_at DESC`,
      args: batch,
    });
    for (const row of result.rows) {
      const key = `${String(row.episode_id)}:${String(row.source_key)}`;
      if (!pageUrls.has(key)) pageUrls.set(key, String(row.page_url));
    }
  }

  for (const pair of pairs) {
    const pageUrl = pageUrls.get(`${pair.episodeId}:${pair.sourceKey}`);
    if (!pageUrl) {
      out.skipped += 1;
      continue;
    }
    const dedupeKey = `verify:repair:${pair.episodeId}:${pair.sourceKey}:${dayKey}`;
    const inserted = await client.execute({
      sql: `INSERT INTO jobs (
              id, source_key, type, status, payload, dedupe_key, attempts,
              next_run_at, created_at, updated_at
            ) VALUES (?,?,?,?,?,?,?,?,?,?)
            ON CONFLICT(dedupe_key) DO NOTHING
            RETURNING id`,
      args: [
        newJobId(),
        pair.sourceKey,
        "verify",
        "QUEUED",
        JSON.stringify({
          animeId: pair.animeId,
          episodeId: pair.episodeId,
          sourceEpisodeUrl: pageUrl,
        }),
        dedupeKey,
        0,
        now,
        now,
        now,
      ],
    });
    if (inserted.rows.length > 0) {
      out.applied += 1;
      await logEvent(client, category, "enqueue-verify", `${pair.episodeId}:${pair.sourceKey}`, pair.slug);
    } else {
      out.skipped += 1;
    }
  }
}

/** Enqueue verify untuk episode VERIFIED yang tidak punya stream aktif. */
async function repairVerifiedWithoutStream(client: Client, max: number): Promise<void> {
  const category = "verified_without_stream";
  const out = outcome(category);
  const now = Date.now();

  const rows = await client.execute({
    sql: `SELECT e.id AS episode_id, e.anime_id AS anime_id, a.slug AS slug,
                 e.episode_key AS episode_key
          FROM episodes e
          JOIN anime a ON a.id = e.anime_id
          WHERE e.status = 'VERIFIED'
            AND NOT EXISTS (
              SELECT 1 FROM streams s WHERE s.episode_id = e.id AND s.stale_at IS NULL
            )
            AND a.publication_status IN ('PLAYABLE', 'COMING_SOON')
            AND COALESCE(a.content_policy, 'allowed') <> 'blocked'
          ORDER BY e.updated_at ASC
          LIMIT ?`,
    args: [max],
  });

  const episodes = rows.rows.map((row) => ({
    episodeId: String(row.episode_id),
    animeId: String(row.anime_id),
    slug: String(row.slug),
    episodeKey: String(row.episode_key),
  }));
  out.attempted = episodes.length;

  const pageUrls = new Map<string, { sourceKey: string; pageUrl: string }>();
  const episodeIds = episodes.map((item) => item.episodeId);
  for (let index = 0; index < episodeIds.length; index += 200) {
    const batch = episodeIds.slice(index, index + 200);
    const placeholders = batch.map(() => "?").join(",");
    const result = await client.execute({
      sql: `SELECT episode_id, source_key, page_url FROM episode_sources
            WHERE episode_id IN (${placeholders}) ORDER BY last_seen_at DESC`,
      args: batch,
    });
    for (const row of result.rows) {
      const episodeId = String(row.episode_id);
      if (!pageUrls.has(episodeId)) {
        pageUrls.set(episodeId, {
          sourceKey: String(row.source_key),
          pageUrl: String(row.page_url),
        });
      }
    }
  }

  for (const item of episodes) {
    const source = pageUrls.get(item.episodeId);
    if (!source) {
      out.skipped += 1;
      continue;
    }
    const dedupeKey = `verify:repair:${item.episodeId}:${source.sourceKey}:${dayKey}`;
    const inserted = await client.execute({
      sql: `INSERT INTO jobs (
              id, source_key, type, status, payload, dedupe_key, attempts,
              next_run_at, created_at, updated_at
            ) VALUES (?,?,?,?,?,?,?,?,?,?)
            ON CONFLICT(dedupe_key) DO NOTHING
            RETURNING id`,
      args: [
        newJobId(),
        source.sourceKey,
        "verify",
        "QUEUED",
        JSON.stringify({
          animeId: item.animeId,
          episodeId: item.episodeId,
          sourceEpisodeUrl: source.pageUrl,
        }),
        dedupeKey,
        0,
        now,
        now,
        now,
      ],
    });
    if (inserted.rows.length > 0) {
      out.applied += 1;
      await logEvent(client, category, "enqueue-verify", item.episodeId, item.slug);
    } else {
      out.skipped += 1;
    }
  }
}

/** Kembalikan job RUNNING dengan lease basi ke antrean. */
async function requeueStaleJobs(client: Client, max: number): Promise<void> {
  const category = "stale_running_jobs";
  const out = outcome(category);
  const now = Date.now();
  const rows = await client.execute({
    sql: `SELECT id, type, source_key FROM jobs
          WHERE status = 'RUNNING' AND lease_until IS NOT NULL AND lease_until <= ?
          ORDER BY lease_until ASC LIMIT ?`,
    args: [now, max],
  });
  out.attempted = rows.rows.length;
  for (const row of rows.rows) {
    const updated = await client.execute({
      sql: `UPDATE jobs SET status='QUEUED', lease_owner=NULL, lease_until=NULL,
              next_run_at=?, updated_at=?
            WHERE id=? AND status='RUNNING'`,
      args: [now, now, String(row.id)],
    });
    if (updated.rowsAffected > 0) {
      out.applied += 1;
      await logEvent(client, category, "requeue-stale", String(row.id), `${String(row.type)}:${String(row.source_key)}`);
    } else {
      out.skipped += 1;
    }
  }
}

/** Kembalikan job FAILED yang masih di bawah max_attempts ke antrean. */
async function requeueFailedJobs(client: Client, max: number): Promise<void> {
  const category = "failed_jobs_retryable";
  const out = outcome(category);
  const now = Date.now();
  const maxAttempts = Number(process.env.WORKER_MAX_ATTEMPTS ?? 8);
  const rows = await client.execute({
    sql: `SELECT id, type, source_key, attempts FROM jobs
          WHERE status = 'FAILED' AND attempts < ?
          ORDER BY updated_at ASC LIMIT ?`,
    args: [maxAttempts, max],
  });
  out.attempted = rows.rows.length;
  for (const row of rows.rows) {
    const updated = await client.execute({
      sql: `UPDATE jobs SET status='QUEUED', next_run_at=?, updated_at=?
            WHERE id=? AND status='FAILED'`,
      args: [now, now, String(row.id)],
    });
    if (updated.rowsAffected > 0) {
      out.applied += 1;
      await logEvent(client, category, "requeue-failed", String(row.id), `${String(row.type)}:${String(row.source_key)}`);
    } else {
      out.skipped += 1;
    }
  }
}

/**
 * Beri kesempatan kedua untuk job FAILED yang sudah mencapai max_attempts.
 * Job seperti ini tidak akan pernah dicoba lagi setelah satu bug sumber
 * diperbaiki (misal domain mirror berubah). Dibatasi `max` per run dan hanya
 * sekali per hari per job agar tidak berputar tanpa akhir.
 */
async function reviveExhaustedJobs(client: Client, max: number): Promise<void> {
  const category = "failed_jobs_exhausted";
  const out = outcome(category);
  const now = Date.now();
  const maxAttempts = Number(process.env.WORKER_MAX_ATTEMPTS ?? 8);
  const rows = await client.execute({
    sql: `SELECT j.id FROM jobs j
          WHERE j.status = 'FAILED'
            AND j.attempts >= ?
            AND NOT EXISTS (
              SELECT 1 FROM repair_events r
              WHERE r.dedupe_key = 'repair:' || ? || ':' || ? || ':revive-failed:' || j.id
            )
          ORDER BY j.updated_at ASC LIMIT ?`,
    args: [maxAttempts, dayKey, category, max],
  });
  out.attempted = rows.rows.length;
  for (const row of rows.rows) {
    const id = String(row.id);
    const updated = await client.execute({
      sql: `UPDATE jobs SET status='QUEUED', attempts=0, next_run_at=?, updated_at=?
            WHERE id=? AND status='FAILED'`,
      args: [now, now, id],
    });
    if (updated.rowsAffected > 0) {
      out.applied += 1;
      await logEvent(client, category, "revive-failed", id, "attempts direset");
    } else {
      out.skipped += 1;
    }
  }
}

/**
 * Episode bernomor < 1 (misal "episode-000" prolog) menahan seluruh judul
 * sebagai HIDDEN. Tandai sebagai spesial supaya nomor reguler tetap bersih
 * tanpa menghapus stream yang sudah terverifikasi.
 */
async function markInvalidNumberEpisodesSpecial(client: Client, max: number): Promise<void> {
  const category = "episode_number_invalid";
  const out = outcome(category);
  const rows = await client.execute({
    sql: `SELECT id FROM episodes
          WHERE is_special = 0 AND number IS NOT NULL
            AND (number < 1 OR number <> CAST(number AS INTEGER))
          ORDER BY created_at ASC LIMIT ?`,
    args: [max],
  });
  out.attempted = rows.rows.length;
  for (const row of rows.rows) {
    const id = String(row.id);
    const updated = await client.execute({
      sql: `UPDATE episodes SET is_special = 1, updated_at = ?
            WHERE id = ? AND is_special = 0`,
      args: [Date.now(), id],
    });
    if (updated.rowsAffected > 0) {
      out.applied += 1;
      await logEvent(client, category, "mark-episode-special", id, "nomor tidak valid");
    } else {
      out.skipped += 1;
    }
  }
}

/** Enqueue ulang job detail untuk anime yang bermasalah. */
async function enqueueDetailJobs(
  client: Client,
  category: string,
  targets: { id: string; slug: string; sourceStatus: string }[],
): Promise<void> {
  const out = outcome(category);
  out.attempted = targets.length;
  if (targets.length === 0) return;

  const now = Date.now();
  const ids = targets.map((target) => target.id);
  const sources = new Map<string, { sourceKey: string; sourceAnimeKey: string }>();
  for (let index = 0; index < ids.length; index += 200) {
    const batch = ids.slice(index, index + 200);
    const placeholders = batch.map(() => "?").join(",");
    const result = await client.execute({
      sql: `SELECT anime_id, source_key, source_anime_key FROM anime_sources
            WHERE anime_id IN (${placeholders}) ORDER BY last_seen_at DESC`,
      args: batch,
    });
    for (const row of result.rows) {
      const animeId = String(row.anime_id);
      if (!sources.has(animeId)) {
        sources.set(animeId, {
          sourceKey: String(row.source_key),
          sourceAnimeKey: String(row.source_anime_key),
        });
      }
    }
  }

  for (const target of targets) {
    const source = sources.get(target.id);
    if (!source) {
      out.skipped += 1;
      continue;
    }
    const fallbackStatus =
      target.sourceStatus === "COMPLETED" || target.sourceStatus === "UPCOMING"
        ? target.sourceStatus
        : "ONGOING";
    const dedupeKey = `detail:${source.sourceKey}:${source.sourceAnimeKey}`;
    await client.execute({
      sql: `INSERT INTO jobs (
              id, source_key, type, status, payload, dedupe_key, attempts,
              next_run_at, created_at, updated_at
            ) VALUES (?,?,?,?,?,?,?,?,?,?)
            ON CONFLICT(dedupe_key) DO UPDATE SET
              status = CASE WHEN status = 'RUNNING' THEN status ELSE 'QUEUED' END,
              attempts = CASE WHEN status = 'RUNNING' THEN attempts ELSE 0 END,
              lease_owner = CASE WHEN status = 'RUNNING' THEN lease_owner ELSE NULL END,
              lease_until = CASE WHEN status = 'RUNNING' THEN lease_until ELSE NULL END,
              next_run_at = CASE WHEN status = 'RUNNING' THEN next_run_at ELSE excluded.next_run_at END,
              updated_at = excluded.updated_at`,
      args: [
        newJobId(),
        source.sourceKey,
        "detail",
        "QUEUED",
        JSON.stringify({
          sourceAnimeKey: source.sourceAnimeKey,
          fallbackStatus,
        }),
        dedupeKey,
        0,
        now,
        now,
        now,
      ],
    });
    out.applied += 1;
    await logEvent(client, category, "enqueue-detail", target.slug, dedupeKey);
  }
}

/** Hitung ulang publication_status untuk anime tertentu. */
async function recomputePublication(
  client: Client,
  category: string,
  ids: string[],
): Promise<void> {
  const out = outcome(category);
  out.attempted = ids.length;
  if (ids.length === 0) return;

  const placeholders = ids.map(() => "?").join(",");
  const now = Date.now();
  const result = await client.execute({
    sql: `WITH calc AS (
        SELECT
          a.id AS id,
          CASE
            WHEN a.content_policy = 'blocked' THEN 'HIDDEN'
            WHEN TRIM(COALESCE(a.title, '')) = '' OR TRIM(COALESCE(a.poster_url, '')) = '' THEN 'HIDDEN'
            WHEN a.source_status = 'UPCOMING' AND a.year IS NOT NULL
              AND a.year >= CAST(strftime('%Y','now') AS INTEGER) THEN 'COMING_SOON'
            WHEN TRIM(COALESCE(a.type, '')) = '' THEN 'HIDDEN'
            WHEN NOT EXISTS (
              SELECT 1 FROM episodes e
              WHERE e.anime_id = a.id AND e.is_special = 0 AND e.number IS NOT NULL
            ) THEN 'HIDDEN'
            WHEN EXISTS (
              SELECT 1 FROM episodes e
              WHERE e.anime_id = a.id AND e.is_special = 0 AND e.number IS NOT NULL
                AND (e.number <> CAST(e.number AS INTEGER) OR e.number < 1)
            ) THEN 'HIDDEN'
            WHEN EXISTS (
              SELECT 1 FROM episodes e
              WHERE e.anime_id = a.id AND e.is_special = 0 AND e.number IS NOT NULL
                AND e.status = 'VERIFIED'
            ) THEN 'PLAYABLE'
            ELSE 'HIDDEN'
          END AS new_status,
          (SELECT COUNT(*) FROM episodes e
            WHERE e.anime_id = a.id AND e.is_special = 0 AND e.number IS NOT NULL) AS regular_count,
          (SELECT COUNT(*) FROM episodes e
            WHERE e.anime_id = a.id AND e.is_special = 0 AND e.number IS NOT NULL
              AND e.status = 'VERIFIED') AS verified_count
        FROM anime a
        WHERE a.id IN (${placeholders})
      )
      UPDATE anime
      SET publication_status = (SELECT new_status FROM calc WHERE calc.id = anime.id),
          regular_episode_count = (SELECT regular_count FROM calc WHERE calc.id = anime.id),
          verified_episode_count = (SELECT verified_count FROM calc WHERE calc.id = anime.id),
          updated_at = ?
      WHERE id IN (SELECT id FROM calc)`,
    args: [...ids, now],
  });
  out.applied = result.rowsAffected;
  out.skipped = Math.max(0, ids.length - result.rowsAffected);
  for (const id of ids) {
    await logEvent(client, category, "recompute-publication", id, null);
  }
}

/** Bangun ulang indeks FTS dari tabel anime. */
async function rebuildFts(client: Client): Promise<void> {
  const category = "fts_mismatch";
  const out = outcome(category);
  out.attempted = 1;
  await client.execute("DELETE FROM anime_fts");
  const result = await client.execute(
    `INSERT INTO anime_fts(anime_id, title, title_alt)
     SELECT id, title, title_alt FROM anime`,
  );
  out.applied = 1;
  await logEvent(client, category, "rebuild-fts", "anime_fts", `rows=${result.rowsAffected}`);
}

/** Hapus stream duplikat (destruktif, hanya manual). */
async function dedupeStreams(client: Client): Promise<void> {
  const category = "duplicate_streams";
  const out = outcome(category);
  out.attempted = 1;
  const result = await client.execute(
    `DELETE FROM streams WHERE id IN (
       SELECT id FROM (
         SELECT s.id,
                ROW_NUMBER() OVER (
                  PARTITION BY s.episode_id, s.source_key
                  ORDER BY s.bytes_verified DESC, s.verified_at DESC, s.id DESC
                ) AS rn
         FROM streams s
         WHERE s.stale_at IS NULL
       ) WHERE rn > 1
     )`,
  );
  out.applied = result.rowsAffected;
  await logEvent(client, category, "dedupe-streams", "batch", `deleted=${result.rowsAffected}`);
}

/** Hapus baris yatim (destruktif, hanya manual). */
async function deleteOrphans(client: Client): Promise<void> {
  const category = "orphan_rows";
  const out = outcome(category);
  out.attempted = 1;
  let deleted = 0;
  const statements = [
    `DELETE FROM episode_sources WHERE NOT EXISTS (
       SELECT 1 FROM episodes e WHERE e.id = episode_sources.episode_id)`,
    `DELETE FROM streams WHERE NOT EXISTS (
       SELECT 1 FROM episodes e WHERE e.id = streams.episode_id)`,
    `DELETE FROM episodes WHERE NOT EXISTS (
       SELECT 1 FROM anime a WHERE a.id = episodes.anime_id)`,
  ];
  for (const sql of statements) {
    const result = await client.execute(sql);
    deleted += result.rowsAffected;
  }
  out.applied = deleted;
  await logEvent(client, category, "delete-orphans", "batch", `deleted=${deleted}`);
}

async function main() {
  const client = createAnimeHubTursoClient();
  try {
    if (apply) await ensureTursoSchema(client);

    const findings = await scanAnomalies(client, { sampleLimit: 0 });
    const active = findings.filter(
      (finding) =>
        finding.count > 0 &&
        (categoryFilter.length === 0 || categoryFilter.includes(finding.category)),
    );

    if (!apply) {
      console.log(
        JSON.stringify(
          {
            mode: "dry-run",
            dayKey,
            limit,
            categories: active.map((finding) => ({
              category: finding.category,
              count: finding.count,
              repair: finding.repair,
              destructive: finding.destructive,
            })),
          },
          null,
          2,
        ),
      );
      console.log("Dry run. Tambahkan --apply untuk menjalankan perbaikan aman.");
      return;
    }

    const now = Date.now();

    for (const finding of active) {
      if (!finding.repair) continue;
      const destructive = finding.destructive;
      if (destructive && !allowDestructive) {
        outcome(finding.category).notes.push("butuh --allow-destructive");
        continue;
      }
      if (finding.category === "expired_direct_streams") {
        await repairExpiredStreams(client, limit);
      } else if (finding.category === "verified_without_stream") {
        await repairVerifiedWithoutStream(client, limit);
      } else if (finding.category === "stale_running_jobs") {
        await requeueStaleJobs(client, limit);
      } else if (finding.category === "failed_jobs_retryable") {
        await requeueFailedJobs(client, limit);
      } else if (finding.category === "failed_jobs_exhausted") {
        await reviveExhaustedJobs(client, limit);
      } else if (finding.category === "missing_metadata") {
        const rows = await client.execute({
          sql: `SELECT id, slug, source_status FROM anime
                WHERE publication_status IN ('PLAYABLE','COMING_SOON') AND (
                  TRIM(COALESCE(synopsis, '')) = ''
                  OR TRIM(COALESCE(poster_url, '')) = ''
                  OR year IS NULL
                  OR genres = '[]'
                )
                ORDER BY updated_at ASC LIMIT ?`,
          args: [limit],
        });
        await enqueueDetailJobs(
          client,
          finding.category,
          rows.rows.map((row) => ({
            id: String(row.id),
            slug: String(row.slug),
            sourceStatus: String(row.source_status),
          })),
        );
      } else if (finding.category === "episode_missing_number") {
        const rows = await client.execute({
          sql: `SELECT DISTINCT a.id, a.slug, a.source_status
                FROM episodes e JOIN anime a ON a.id = e.anime_id
                WHERE e.is_special = 0 AND e.number IS NULL
                ORDER BY a.updated_at ASC LIMIT ?`,
          args: [limit],
        });
        await enqueueDetailJobs(
          client,
          finding.category,
          rows.rows.map((row) => ({
            id: String(row.id),
            slug: String(row.slug),
            sourceStatus: String(row.source_status),
          })),
        );
      } else if (finding.category === "episode_number_invalid") {
        await markInvalidNumberEpisodesSpecial(client, limit);
      } else if (finding.category === "playable_without_verified") {
        const rows = await client.execute({
          sql: `SELECT a.id FROM anime a
                WHERE a.publication_status = 'PLAYABLE' AND NOT EXISTS (
                  SELECT 1 FROM episodes e WHERE e.anime_id = a.id AND e.status = 'VERIFIED'
                )
                ORDER BY a.updated_at ASC LIMIT ?`,
          args: [limit],
        });
        await recomputePublication(
          client,
          finding.category,
          rows.rows.map((row) => String(row.id)),
        );
      } else if (finding.category === "hidden_but_publishable") {
        const rows = await client.execute({
          sql: `SELECT a.id FROM anime a
                WHERE a.publication_status = 'HIDDEN'
                  AND COALESCE(a.content_policy, '') <> 'blocked'
                  AND TRIM(COALESCE(a.title, '')) <> ''
                  AND TRIM(COALESCE(a.poster_url, '')) <> ''
                  AND COALESCE(a.source_status, '') <> 'UPCOMING'
                  AND TRIM(COALESCE(a.type, '')) <> ''
                  AND NOT EXISTS (
                    SELECT 1 FROM episodes e
                    WHERE e.anime_id = a.id AND e.is_special = 0 AND e.number IS NOT NULL
                      AND (e.number <> CAST(e.number AS INTEGER) OR e.number < 1)
                  )
                  AND EXISTS (
                    SELECT 1 FROM episodes e
                    WHERE e.anime_id = a.id AND e.is_special = 0 AND e.number IS NOT NULL
                      AND e.status = 'VERIFIED'
                  )
                ORDER BY a.updated_at ASC LIMIT ?`,
          args: [limit],
        });
        await recomputePublication(
          client,
          finding.category,
          rows.rows.map((row) => String(row.id)),
        );
      } else if (finding.category === "fts_mismatch") {
        await rebuildFts(client);
      } else if (finding.category === "duplicate_streams") {
        await dedupeStreams(client);
      } else if (finding.category === "orphan_rows") {
        await deleteOrphans(client);
      }
    }

    const report = {
      mode: "apply",
      runId,
      dayKey,
      finishedAt: new Date(now).toISOString(),
      limit,
      allowDestructive,
      outcomes: Object.fromEntries(outcomes),
    };

    await mkdir(".health", { recursive: true });
    await writeFile(".health/auto-repair.json", JSON.stringify(report, null, 2));

    const lines = [
      `## AnimeData auto repair (${allowDestructive ? "apply + destruktif" : "apply"})`,
      "",
      "| Kategori | Dicoba | Diterapkan | Dilewati | Catatan |",
      "|---|---|---|---|---|",
      ...[...outcomes.entries()].map(
        ([category, value]) =>
          `| ${category} | ${value.attempted} | ${value.applied} | ${value.skipped} | ${value.notes.join("; ") || "-"} |`,
      ),
    ];
    const markdown = `${lines.join("\n")}\n`;
    await writeFile(".health/auto-repair-summary.md", markdown);
    console.log(markdown);
    if (process.env.GITHUB_STEP_SUMMARY) {
      await appendFile(process.env.GITHUB_STEP_SUMMARY, markdown);
    }
  } finally {
    client.close();
  }
}

void main().catch((error) => {
  console.error(error);
  process.exit(1);
});

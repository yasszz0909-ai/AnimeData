import type { Client } from "@libsql/client";

/**
 * Rule-based doctor untuk database AnimeHub (Turso).
 *
 * Semua query di sini read-only. Dipakai oleh `scripts/health-scan.ts` dan
 * `scripts/auto-repair.ts` supaya deteksi dan perbaikan memakai definisi
 * anomali yang sama.
 */

export type DoctorSeverity = "critical" | "warning" | "info";

export type DoctorSample = {
  target: string;
  detail?: string;
};

export type DoctorFinding = {
  category: string;
  label: string;
  severity: DoctorSeverity;
  /** Jumlah baris/objek yang terkena anomali. */
  count: number;
  samples: DoctorSample[];
  /** Rekomendasi perbaikan otomatis (null = hanya manual). */
  repair: string | null;
  destructive: boolean;
};

export const DOCTOR_MAX_ATTEMPTS = Number(
  process.env.WORKER_MAX_ATTEMPTS ?? 8,
);

type CountResult = number;

async function count(
  client: Client,
  sql: string,
  args: (string | number | null)[] = [],
): Promise<CountResult> {
  const result = await client.execute({ sql, args });
  return Number(result.rows[0]?.n ?? 0);
}

async function samples(
  client: Client,
  sql: string,
  args: (string | number | null)[],
  limit: number,
): Promise<DoctorSample[]> {
  const result = await client.execute({ sql, args });
  return result.rows.slice(0, limit).map((row) => ({
    target: String(row.target ?? ""),
    detail: row.detail === undefined || row.detail === null ? undefined : String(row.detail),
  }));
}

export async function scanAnomalies(
  client: Client,
  options: { sampleLimit?: number } = {},
): Promise<DoctorFinding[]> {
  const sampleLimit = options.sampleLimit ?? 5;
  const now = Date.now();
  const findings: DoctorFinding[] = [];

  // 1. Stream direct kedaluwarsa tanpa embed_url.
  {
    const where = `s.stale_at IS NULL
      AND s.playback_mode = 'direct'
      AND s.expires_at <= ?
      AND s.embed_url IS NULL`;
    const total = await count(
      client,
      `SELECT COUNT(*) AS n FROM streams s WHERE ${where}`,
      [now],
    );
    const list = await samples(
      client,
      `SELECT s.id AS target, a.slug || ' · ' || e.episode_key || ' · ' || s.source_key AS detail
       FROM streams s
       JOIN anime a ON a.id = s.anime_id
       JOIN episodes e ON e.id = s.episode_id
       WHERE ${where}
       ORDER BY s.expires_at ASC
       LIMIT ?`,
      [now, sampleLimit],
      sampleLimit,
    );
    findings.push({
      category: "expired_direct_streams",
      label: "Stream direct kedaluwarsa tanpa embed",
      severity: "critical",
      count: total,
      samples: list,
      repair: "enqueue-verify",
      destructive: false,
    });
  }

  // 1b. Episode VERIFIED tetapi tidak punya stream aktif sama sekali.
  {
    const where = `e.status = 'VERIFIED' AND NOT EXISTS (
      SELECT 1 FROM streams s WHERE s.episode_id = e.id AND s.stale_at IS NULL
    )`;
    const total = await count(client, `SELECT COUNT(*) AS n FROM episodes e WHERE ${where}`);
    const list = await samples(
      client,
      `SELECT e.id AS target, a.slug || ' · ' || e.episode_key AS detail
       FROM episodes e
       JOIN anime a ON a.id = e.anime_id
       WHERE ${where}
       ORDER BY e.updated_at ASC
       LIMIT ?`,
      [sampleLimit],
      sampleLimit,
    );
    findings.push({
      category: "verified_without_stream",
      label: "Episode VERIFIED tanpa stream aktif",
      severity: "warning",
      count: total,
      samples: list,
      repair: "enqueue-verify",
      destructive: false,
    });
  }

  // 2. Job RUNNING dengan lease basi.
  {
    const where = `status = 'RUNNING' AND lease_until IS NOT NULL AND lease_until <= ?`;
    const total = await count(
      client,
      `SELECT COUNT(*) AS n FROM jobs WHERE ${where}`,
      [now],
    );
    const list = await samples(
      client,
      `SELECT id AS target, type || ' · ' || source_key || ' · lease ' || lease_until AS detail
       FROM jobs WHERE ${where} ORDER BY lease_until ASC LIMIT ?`,
      [now, sampleLimit],
      sampleLimit,
    );
    findings.push({
      category: "stale_running_jobs",
      label: "Job RUNNING dengan lease basi",
      severity: "warning",
      count: total,
      samples: list,
      repair: "requeue-stale",
      destructive: false,
    });
  }

  // 3. Job FAILED di bawah max_attempts.
  {
    const total = await count(
      client,
      `SELECT COUNT(*) AS n FROM jobs WHERE status = 'FAILED' AND attempts < ?`,
      [DOCTOR_MAX_ATTEMPTS],
    );
    const list = await samples(
      client,
      `SELECT id AS target, type || ' · ' || source_key || ' · attempts ' || attempts AS detail
       FROM jobs WHERE status = 'FAILED' AND attempts < ?
       ORDER BY updated_at ASC LIMIT ?`,
      [DOCTOR_MAX_ATTEMPTS, sampleLimit],
      sampleLimit,
    );
    findings.push({
      category: "failed_jobs_retryable",
      label: "Job FAILED masih di bawah max_attempts",
      severity: "warning",
      count: total,
      samples: list,
      repair: "requeue-failed",
      destructive: false,
    });
  }

  // 3b. Job FAILED yang sudah mencapai max_attempts: perlu kesempatan kedua
  // setelah bug sumber diperbaiki (misal domain sumber berubah).
  {
    const total = await count(
      client,
      `SELECT COUNT(*) AS n FROM jobs WHERE status = 'FAILED' AND attempts >= ?`,
      [DOCTOR_MAX_ATTEMPTS],
    );
    const list = await samples(
      client,
      `SELECT id AS target,
              type || ' · ' || source_key || ' · attempts ' || attempts || ' · ' ||
              COALESCE(last_error, '') AS detail
       FROM jobs WHERE status = 'FAILED' AND attempts >= ?
       ORDER BY updated_at ASC LIMIT ?`,
      [DOCTOR_MAX_ATTEMPTS, sampleLimit],
      sampleLimit,
    );
    findings.push({
      category: "failed_jobs_exhausted",
      label: "Job FAILED sudah mencapai max_attempts",
      severity: "warning",
      count: total,
      samples: list,
      repair: "revive-failed",
      destructive: false,
    });
  }

  // 4. Episode tanpa nomor.
  {
    const where = `e.is_special = 0 AND e.number IS NULL`;
    const total = await count(
      client,
      `SELECT COUNT(*) AS n FROM episodes e WHERE ${where}`,
    );
    const list = await samples(
      client,
      `SELECT e.id AS target, a.slug || ' · ' || e.episode_key AS detail
       FROM episodes e JOIN anime a ON a.id = e.anime_id
       WHERE ${where} ORDER BY e.created_at ASC LIMIT ?`,
      [sampleLimit],
      sampleLimit,
    );
    findings.push({
      category: "episode_missing_number",
      label: "Episode tanpa nomor",
      severity: "warning",
      count: total,
      samples: list,
      repair: "enqueue-detail",
      destructive: false,
    });
  }

  // 4b. Episode bernomor tidak masuk akal (0 atau negatif). Nomor seperti ini
  // membuat aturan publikasi menahan seluruh judul sebagai HIDDEN.
  {
    const where = `e.is_special = 0 AND e.number IS NOT NULL AND (e.number < 1 OR e.number <> CAST(e.number AS INTEGER))`;
    const total = await count(
      client,
      `SELECT COUNT(*) AS n FROM episodes e WHERE ${where}`,
    );
    const list = await samples(
      client,
      `SELECT e.id AS target, a.slug || ' · ' || e.episode_key || ' · nomor ' || e.number AS detail
       FROM episodes e JOIN anime a ON a.id = e.anime_id
       WHERE ${where} ORDER BY e.created_at ASC LIMIT ?`,
      [sampleLimit],
      sampleLimit,
    );
    findings.push({
      category: "episode_number_invalid",
      label: "Episode bernomor < 1 atau pecahan",
      severity: "warning",
      count: total,
      samples: list,
      repair: "mark-episode-special",
      destructive: false,
    });
  }

  // 5. Duplikat nomor episode reguler dalam satu anime.
  {
    const total = await count(
      client,
      `SELECT COUNT(*) AS n FROM (
         SELECT e.anime_id, CAST(e.number AS INTEGER) AS num
         FROM episodes e
         WHERE e.is_special = 0 AND e.number IS NOT NULL
         GROUP BY e.anime_id, CAST(e.number AS INTEGER)
         HAVING COUNT(*) > 1
       )`,
    );
    const list = await samples(
      client,
      `SELECT a.slug || '#' || CAST(e.number AS INTEGER) AS target,
              COUNT(*) || ' episode' AS detail
       FROM episodes e JOIN anime a ON a.id = e.anime_id
       WHERE e.is_special = 0 AND e.number IS NOT NULL
       GROUP BY e.anime_id, CAST(e.number AS INTEGER)
       HAVING COUNT(*) > 1
       LIMIT ?`,
      [sampleLimit],
      sampleLimit,
    );
    findings.push({
      category: "episode_duplicate_number",
      label: "Nomor episode duplikat",
      severity: "warning",
      count: total,
      samples: list,
      repair: null,
      destructive: true,
    });
  }

  // 6. Metadata kosong pada anime yang tampil publik.
  {
    const where = `a.publication_status IN ('PLAYABLE','COMING_SOON') AND (
      TRIM(COALESCE(a.synopsis, '')) = ''
      OR TRIM(COALESCE(a.poster_url, '')) = ''
      OR a.year IS NULL
      OR a.genres = '[]'
    )`;
    const total = await count(client, `SELECT COUNT(*) AS n FROM anime a WHERE ${where}`);
    const list = await samples(
      client,
      `SELECT a.slug AS target,
              CASE WHEN TRIM(COALESCE(a.synopsis, '')) = '' THEN 'sinopsis ' ELSE '' END ||
              CASE WHEN TRIM(COALESCE(a.poster_url, '')) = '' THEN 'poster ' ELSE '' END ||
              CASE WHEN a.year IS NULL THEN 'tahun ' ELSE '' END ||
              CASE WHEN a.genres = '[]' THEN 'genre' ELSE '' END AS detail
       FROM anime a WHERE ${where} ORDER BY a.updated_at ASC LIMIT ?`,
      [sampleLimit],
      sampleLimit,
    );
    findings.push({
      category: "missing_metadata",
      label: "Metadata kosong pada anime publik",
      severity: "warning",
      count: total,
      samples: list,
      repair: "enqueue-detail",
      destructive: false,
    });
  }

  // 7. Stream duplikat per episode + source (yang belum basi).
  {
    const total = await count(
      client,
      `SELECT COUNT(*) AS n FROM (
         SELECT s.episode_id, s.source_key
         FROM streams s
         WHERE s.stale_at IS NULL
         GROUP BY s.episode_id, s.source_key
         HAVING COUNT(*) > 1
       )`,
    );
    const list = await samples(
      client,
      `SELECT a.slug || ' · ' || e.episode_key || ' · ' || s.source_key AS target,
              COUNT(*) || ' stream' AS detail
       FROM streams s
       JOIN episodes e ON e.id = s.episode_id
       JOIN anime a ON a.id = s.anime_id
       WHERE s.stale_at IS NULL
       GROUP BY s.episode_id, s.source_key
       HAVING COUNT(*) > 1
       LIMIT ?`,
      [sampleLimit],
      sampleLimit,
    );
    findings.push({
      category: "duplicate_streams",
      label: "Stream duplikat per episode + source",
      severity: "warning",
      count: total,
      samples: list,
      repair: "dedupe-streams",
      destructive: true,
    });
  }

  // 8. Anime PLAYABLE tanpa episode VERIFIED.
  {
    const where = `a.publication_status = 'PLAYABLE' AND NOT EXISTS (
      SELECT 1 FROM episodes e WHERE e.anime_id = a.id AND e.status = 'VERIFIED'
    )`;
    const total = await count(client, `SELECT COUNT(*) AS n FROM anime a WHERE ${where}`);
    const list = await samples(
      client,
      `SELECT a.slug AS target, 'PLAYABLE tanpa episode VERIFIED' AS detail
       FROM anime a WHERE ${where} ORDER BY a.updated_at ASC LIMIT ?`,
      [sampleLimit],
      sampleLimit,
    );
    findings.push({
      category: "playable_without_verified",
      label: "Anime PLAYABLE tanpa episode VERIFIED",
      severity: "critical",
      count: total,
      samples: list,
      repair: "recompute-publication",
      destructive: false,
    });
  }

  // 8b. Anime HIDDEN yang sebenarnya sudah memenuhi syarat publikasi.
  //     Terjadi kalau aturan publikasi berubah atau metadata dilengkapi
  //     setelah episode terakhir diverifikasi tanpa ada pemicu recompute.
  {
    const where = `a.publication_status = 'HIDDEN'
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
      )`;
    const total = await count(
      client,
      `SELECT COUNT(*) AS n FROM anime a WHERE ${where}`,
    );
    const list = await samples(
      client,
      `SELECT a.slug AS target, 'HIDDEN padahal sudah memenuhi syarat' AS detail
       FROM anime a WHERE ${where} ORDER BY a.updated_at ASC LIMIT ?`,
      [sampleLimit],
      sampleLimit,
    );
    findings.push({
      category: "hidden_but_publishable",
      label: "Anime HIDDEN padahal sudah memenuhi syarat publikasi",
      severity: "warning",
      count: total,
      samples: list,
      repair: "recompute-publication",
      destructive: false,
    });
  }

  // 9. Baris yatim.
  {
    const episodes = await count(
      client,
      `SELECT COUNT(*) AS n FROM episodes e
       WHERE NOT EXISTS (SELECT 1 FROM anime a WHERE a.id = e.anime_id)`,
    );
    const streams = await count(
      client,
      `SELECT COUNT(*) AS n FROM streams s
       WHERE NOT EXISTS (SELECT 1 FROM episodes e WHERE e.id = s.episode_id)`,
    );
    const sources = await count(
      client,
      `SELECT COUNT(*) AS n FROM episode_sources es
       WHERE NOT EXISTS (SELECT 1 FROM episodes e WHERE e.id = es.episode_id)`,
    );
    const list = await samples(
      client,
      `SELECT 'episodes:' || e.id AS target, 'anime tidak ada' AS detail
       FROM episodes e WHERE NOT EXISTS (SELECT 1 FROM anime a WHERE a.id = e.anime_id)
       UNION ALL
       SELECT 'streams:' || s.id, 'episode tidak ada'
       FROM streams s WHERE NOT EXISTS (SELECT 1 FROM episodes e WHERE e.id = s.episode_id)
       LIMIT ?`,
      [sampleLimit],
      sampleLimit,
    );
    findings.push({
      category: "orphan_rows",
      label: "Baris yatim",
      severity: "warning",
      count: episodes + streams + sources,
      samples: list,
      repair: "delete-orphans",
      destructive: true,
    });
  }

  // 10. Indeks FTS tidak sinkron.
  {
    const missing = await count(
      client,
      `SELECT COUNT(*) AS n FROM anime a
       WHERE NOT EXISTS (SELECT 1 FROM anime_fts f WHERE f.anime_id = a.id)`,
    );
    const extra = await count(
      client,
      `SELECT COUNT(*) AS n FROM anime_fts f
       WHERE NOT EXISTS (SELECT 1 FROM anime a WHERE a.id = f.anime_id)`,
    );
    const list = await samples(
      client,
      `SELECT a.id AS target, 'tidak ada di anime_fts' AS detail FROM anime a
       WHERE NOT EXISTS (SELECT 1 FROM anime_fts f WHERE f.anime_id = a.id)
       LIMIT ?`,
      [sampleLimit],
      sampleLimit,
    );
    findings.push({
      category: "fts_mismatch",
      label: "Indeks FTS tidak sinkron dengan tabel anime",
      severity: "warning",
      count: missing + extra,
      samples: list,
      repair: "rebuild-fts",
      destructive: false,
    });
  }

  return findings;
}

export function summarizeFindings(findings: DoctorFinding[]): {
  total: number;
  critical: number;
  warning: number;
  categories: number;
} {
  return {
    total: findings.reduce((sum, finding) => sum + finding.count, 0),
    critical: findings.filter(
      (finding) => finding.count > 0 && finding.severity === "critical",
    ).length,
    warning: findings.filter(
      (finding) => finding.count > 0 && finding.severity === "warning",
    ).length,
    categories: findings.filter((finding) => finding.count > 0).length,
  };
}

export function findingsToMarkdown(findings: DoctorFinding[]): string {
  const lines = ["## AnimeData health scan", "", "| Kategori | Severity | Jumlah |", "|---|---|---|"];
  for (const finding of findings) {
    lines.push(`| ${finding.label} | ${finding.severity} | ${finding.count} |`);
  }
  return `${lines.join("\n")}\n`;
}

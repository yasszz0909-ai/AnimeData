/**
 * Laporan diagnostik kolektor: kondisi katalog, antrean job, dan episode
 * per sumber. Dijalankan oleh workflow "AnimeData Status Report" yang
 * meng-commit hasilnya ke branch `reports/status`.
 *
 * Env: STATUS_OUT (default reports/animehub-status.json)
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createAnimeHubTursoClient } from "../src/lib/animehub/turso/client";

type Row = Record<string, unknown>;

function num(value: unknown): number {
  return Number(value ?? 0);
}

async function main() {
  const client = createAnimeHubTursoClient();
  const outPath = process.env.STATUS_OUT || join(process.cwd(), "reports", "animehub-status.json");

  async function rows(sql: string, args: (string | number | null)[] = []): Promise<Row[]> {
    const result = await client.execute({ sql, args });
    return result.rows as Row[];
  }

  const publication = Object.fromEntries(
    (await rows(
      "SELECT publication_status AS k, COUNT(*) AS n FROM anime GROUP BY publication_status",
    )).map((r) => [String(r.k), num(r.n)]),
  );

  const perSource = await rows(`
    SELECT
      s.source_key AS source_key,
      COUNT(*) AS anime_sources,
      SUM(CASE WHEN TRIM(COALESCE(a.type, '')) <> '' THEN 1 ELSE 0 END) AS detailed,
      SUM(CASE WHEN a.publication_status = 'PLAYABLE' THEN 1 ELSE 0 END) AS playable,
      SUM(CASE WHEN a.publication_status = 'HIDDEN' THEN 1 ELSE 0 END) AS hidden,
      SUM(CASE WHEN NOT EXISTS (
        SELECT 1 FROM episodes e WHERE e.anime_id = a.id AND e.is_special = 0
      ) THEN 1 ELSE 0 END) AS no_episodes
    FROM anime_sources s
    JOIN anime a ON a.id = s.anime_id
    GROUP BY s.source_key
    ORDER BY s.source_key
  `);

  const jobs = await rows(`
    SELECT source_key, type, status, COUNT(*) AS n
    FROM jobs
    GROUP BY source_key, type, status
    ORDER BY source_key, type, status
  `);

  const jobErrors = await rows(`
    SELECT source_key, type, status, SUBSTR(COALESCE(last_error, '(kosong)'), 1, 160) AS err, COUNT(*) AS n
    FROM jobs
    WHERE status IN ('FAILED', 'QUEUED', 'RUNNING') AND COALESCE(last_error, '') <> ''
    GROUP BY source_key, type, status, err
    ORDER BY n DESC
    LIMIT 40
  `);

  const jobAges = await rows(`
    SELECT source_key, type, status, COUNT(*) AS n,
           MIN(updated_at) AS oldest, MAX(updated_at) AS newest
    FROM jobs
    WHERE status IN ('QUEUED', 'RUNNING')
    GROUP BY source_key, type, status
  `);

  const queuePriority = await rows(`
    SELECT
      SUM(CASE WHEN a.id IS NOT NULL
                AND COALESCE(a.regular_episode_count, 0) > 0
                AND COALESCE(a.verified_episode_count, 0) >= COALESCE(a.regular_episode_count, 0) - 1
               THEN 1 ELSE 0 END) AS near_complete,
      SUM(CASE WHEN COALESCE(a.verified_episode_count, 0) = 0 THEN 1 ELSE 0 END) AS no_verified,
      COUNT(*) AS total
    FROM jobs j
    LEFT JOIN anime a ON a.id = json_extract(j.payload, '$.animeId')
    WHERE j.status = 'QUEUED' AND j.type = 'verify'
  `);

  const deadLetter = await rows(`
    SELECT source_key, COUNT(*) AS n
    FROM jobs
    WHERE status = 'FAILED' AND COALESCE(requeue_count, 0) >= 3
    GROUP BY source_key
    ORDER BY n DESC
    LIMIT 10
  `);

  const episodesBySource = await rows(`
    SELECT es.source_key AS source_key, e.status AS status, COUNT(DISTINCT e.id) AS n
    FROM episode_sources es
    JOIN episodes e ON e.id = es.episode_id
    GROUP BY es.source_key, e.status
  `);

  const topEpisodeErrors = await rows(`
    SELECT SUBSTR(COALESCE(last_error, '(kosong)'), 1, 160) AS err, COUNT(*) AS n
    FROM episodes
    WHERE status = 'FAILED'
    GROUP BY err
    ORDER BY n DESC
    LIMIT 20
  `);

  const windowHours = 3;
  const windowStart = Date.now() - windowHours * 60 * 60 * 1000;

  const recentJobs = await rows(
    `SELECT source_key, type, status, COUNT(*) AS n
     FROM jobs
     WHERE updated_at >= ?
     GROUP BY source_key, type, status
     ORDER BY source_key, type, status`,
    [windowStart],
  );

  const sourceHealth = await rows(
    `SELECT source_key,
            SUM(CASE WHEN status = 'DONE' THEN 1 ELSE 0 END) AS done,
            SUM(CASE WHEN status = 'FAILED' THEN 1 ELSE 0 END) AS failed,
            SUM(CASE WHEN status = 'QUEUED' AND COALESCE(last_error, '') <> '' THEN 1 ELSE 0 END) AS retrying
     FROM jobs
     WHERE updated_at >= ?
     GROUP BY source_key
     ORDER BY done DESC`,
    [windowStart],
  );

  const hiddenReasons = await rows(`
    SELECT
      CASE
        WHEN a.content_policy = 'blocked' THEN 'blocked'
        WHEN TRIM(COALESCE(a.title, '')) = '' OR TRIM(COALESCE(a.poster_url, '')) = '' THEN 'no title/poster'
        WHEN a.source_status = 'UPCOMING' THEN 'upcoming'
        WHEN TRIM(COALESCE(a.type, '')) = '' THEN 'no type'
        WHEN NOT EXISTS (SELECT 1 FROM episodes e WHERE e.anime_id = a.id AND e.is_special = 0 AND e.number IS NOT NULL) THEN 'no episodes'
        ELSE 'episodes not verified'
      END AS reason,
      COUNT(*) AS n
    FROM anime a
    WHERE a.publication_status = 'HIDDEN'
    GROUP BY reason
    ORDER BY n DESC
  `);

  const episodeCompleteness = await rows(`
    SELECT
      SUM(CASE WHEN total_episodes > 0 AND verified >= total_episodes THEN 1 ELSE 0 END) AS complete,
      SUM(CASE WHEN total_episodes > 0 AND verified < total_episodes THEN 1 ELSE 0 END) AS partial,
      SUM(CASE WHEN total_episodes IS NULL OR total_episodes <= 0 THEN 1 ELSE 0 END) AS unknown_total,
      SUM(verified) AS verified_episodes,
      SUM(CASE WHEN total_episodes > 0 THEN total_episodes ELSE 0 END) AS expected_episodes
    FROM (
      SELECT a.total_episodes AS total_episodes,
             (SELECT COUNT(*) FROM episodes e
               WHERE e.anime_id = a.id AND e.is_special = 0 AND e.number IS NOT NULL
                 AND e.status = 'VERIFIED') AS verified
      FROM anime a
      WHERE a.publication_status = 'PLAYABLE'
    )
  `);

  const biggestEpisodeGaps = await rows(`
    SELECT a.id AS id, a.title AS title, a.total_episodes AS total_episodes, t.verified AS verified
    FROM anime a
    JOIN (
      SELECT a2.id AS id,
             (SELECT COUNT(*) FROM episodes e
               WHERE e.anime_id = a2.id AND e.is_special = 0 AND e.number IS NOT NULL
                 AND e.status = 'VERIFIED') AS verified
      FROM anime a2
      WHERE a2.publication_status = 'PLAYABLE'
    ) t ON t.id = a.id
    WHERE a.total_episodes IS NOT NULL AND a.total_episodes > 0
      AND t.verified < a.total_episodes
    ORDER BY (a.total_episodes - t.verified) DESC
    LIMIT 15
  `);

  const streamStats = await rows(`
    SELECT
      COUNT(*) AS total,
      SUM(CASE WHEN stale_at IS NULL THEN 1 ELSE 0 END) AS active,
      SUM(CASE WHEN stale_at IS NOT NULL THEN 1 ELSE 0 END) AS stale,
      SUM(CASE WHEN stale_at IS NULL AND COALESCE(embed_url, '') <> '' THEN 1 ELSE 0 END) AS embed,
      SUM(CASE WHEN stale_at IS NULL AND COALESCE(embed_url, '') = '' THEN 1 ELSE 0 END) AS direct_only
    FROM streams
  `);

  const streamCoverage = await rows(`
    SELECT
      SUM(CASE WHEN n > 0 THEN 1 ELSE 0 END) AS episodes_with_stream,
      SUM(CASE WHEN n = 0 THEN 1 ELSE 0 END) AS episodes_without_stream
    FROM (
      SELECT e.id AS id,
             (SELECT COUNT(*) FROM streams s
               WHERE s.episode_id = e.id AND s.stale_at IS NULL) AS n
      FROM episodes e
      WHERE e.status = 'VERIFIED'
    )
  `);

  const streamServerMix = await rows(`
    SELECT server, COUNT(*) AS n
    FROM streams
    WHERE stale_at IS NULL
    GROUP BY server
    ORDER BY n DESC
    LIMIT 12
  `);

  client.close();

  // ETA menuju target playable: pakai riwayat sampel laporan sebelumnya.
  const playableNow = num(publication.PLAYABLE ?? 0);
  const doneInWindow = recentJobs
    .filter((row) => String(row.status) === "DONE")
    .reduce((sum, row) => sum + num(row.n), 0);
  const throughputJobsPerHour = Number((doneInWindow / windowHours).toFixed(1));

  let history: { at: string; playable: number }[] = [];
  try {
    const previous = JSON.parse(readFileSync(outPath, "utf8")) as {
      history?: { at: string; playable: number }[];
    };
    if (Array.isArray(previous.history)) history = previous.history;
  } catch {
    // laporan pertama: riwayat masih kosong
  }
  history.push({ at: new Date().toISOString(), playable: playableNow });
  history = history.slice(-72);

  const target = Number(process.env.PLAYABLE_TARGET ?? 7000);
  const firstSample = history[0];
  const historyHours = firstSample
    ? (Date.now() - Date.parse(firstSample.at)) / 3_600_000
    : 0;
  const playablePerHour =
    historyHours > 0.05 && firstSample
      ? (playableNow - firstSample.playable) / historyHours
      : 0;
  const remaining = Math.max(0, target - playableNow);
  const eta = {
    target,
    playableNow,
    remaining,
    windowHours,
    throughputJobsPerHour,
    playablePerHour: Number(playablePerHour.toFixed(1)),
    hoursToTarget:
      playablePerHour > 0
        ? Number((remaining / playablePerHour).toFixed(1))
        : null,
    samples: history.length,
  };

  const report = {
    generatedAt: new Date().toISOString(),
    publication,
    perSource,
    jobs,
    jobErrors,
    jobAges,
    queuePriority: queuePriority[0] ?? null,
    deadLetter,
    episodesBySource,
    topEpisodeErrors,
    hiddenReasons,
    episodeCompleteness,
    biggestEpisodeGaps,
    streamStats,
    streamCoverage,
    streamServerMix,
    windowHours,
    recentJobs,
    sourceHealth,
    eta,
    history,
  };

  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2).slice(0, 4000));
}

await main();

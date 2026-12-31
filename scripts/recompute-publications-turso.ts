import { createAnimeHubTursoClient } from "../src/lib/animehub/turso/client";

const client = createAnimeHubTursoClient();
const now = Date.now();

const before = await client.execute(
  "SELECT publication_status, COUNT(*) AS n FROM anime GROUP BY publication_status",
);
console.table(before.rows.map((r) => ({ status: r.publication_status, n: r.n })));

const SQL = `WITH calc AS (
    SELECT
      a.id AS id,
      CASE
        WHEN a.content_policy = 'blocked' THEN 'HIDDEN'
        WHEN TRIM(COALESCE(a.title, '')) = '' OR TRIM(COALESCE(a.poster_url, '')) = '' THEN 'HIDDEN'
        WHEN a.source_status = 'UPCOMING' AND (
          (a.airing_at IS NOT NULL AND a.airing_at > CAST(strftime('%s','now') AS INTEGER) * 1000)
          OR (a.year IS NOT NULL AND a.year >= CAST(strftime('%Y','now') AS INTEGER))
        ) THEN 'COMING_SOON'
        WHEN TRIM(COALESCE(a.type, '')) = '' THEN 'HIDDEN'
        -- Sinopsis tidak memblokir publikasi (selaras dengan backend.ts).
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
  )
  UPDATE anime
  SET publication_status = (SELECT new_status FROM calc WHERE calc.id = anime.id),
      regular_episode_count = (SELECT regular_count FROM calc WHERE calc.id = anime.id),
      verified_episode_count = (SELECT verified_count FROM calc WHERE calc.id = anime.id),
      last_verified_at = CASE
        WHEN (SELECT new_status FROM calc WHERE calc.id = anime.id) = 'PLAYABLE' THEN ?
        ELSE last_verified_at
      END,
      updated_at = ?
  WHERE id IN (SELECT id FROM calc)
  RETURNING publication_status`;

const result = await client.execute({ sql: SQL, args: [now, now] });
console.log(`Baris diperiksa: ${result.rows.length}`);

const after = await client.execute(
  "SELECT publication_status, COUNT(*) AS n FROM anime GROUP BY publication_status",
);
console.table(after.rows.map((r) => ({ status: r.publication_status, n: r.n })));

const version = await client.execute(
  "UPDATE catalog_version SET version = version + 1, updated_at = ? WHERE id = 1 RETURNING version",
  [now],
);
console.log("Versi katalog:", version.rows[0]?.version);

client.close();

import { createAnimeHubTursoClient } from "../src/lib/animehub/turso/client";

const client = createAnimeHubTursoClient();

const rows = await client.execute(`
  SELECT
    CASE
      WHEN a.content_policy = 'blocked' THEN 'blocked'
      WHEN TRIM(COALESCE(a.title, '')) = '' OR TRIM(COALESCE(a.poster_url, '')) = '' THEN 'no title/poster'
      WHEN a.source_status = 'UPCOMING' THEN 'upcoming'
      WHEN TRIM(COALESCE(a.type, '')) = '' THEN 'no type'
      WHEN NOT EXISTS (SELECT 1 FROM episodes e WHERE e.anime_id = a.id AND e.is_special = 0 AND e.number IS NOT NULL) THEN 'no regular episodes'
      WHEN EXISTS (SELECT 1 FROM episodes e WHERE e.anime_id = a.id AND e.is_special = 0 AND e.number IS NOT NULL AND (e.number <> CAST(e.number AS INTEGER) OR e.number < 1)) THEN 'bad episode number'
      WHEN NOT EXISTS (SELECT 1 FROM episodes e WHERE e.anime_id = a.id AND e.is_special = 0 AND e.number IS NOT NULL AND e.status = 'VERIFIED') THEN 'episodes not verified'
      ELSE 'other'
    END AS reason,
    COUNT(*) AS n
  FROM anime a
  WHERE a.publication_status = 'HIDDEN'
  GROUP BY reason
  ORDER BY n DESC
`);
console.table(rows.rows.map((r) => ({ reason: r.reason, n: r.n })));

client.close();

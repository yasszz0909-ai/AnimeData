import { createAnimeHubTursoClient } from "../src/lib/animehub/turso/client";

const client = createAnimeHubTursoClient();

const base = `FROM anime a
  WHERE a.publication_status = 'HIDDEN'
    AND (TRIM(COALESCE(a.title, '')) = '' OR TRIM(COALESCE(a.poster_url, '')) = '')`;

const total = await client.execute(`SELECT COUNT(*) n ${base}`);
console.log("hidden tanpa judul/poster:", total.rows[0]?.n);

const withSource = await client.execute(`SELECT COUNT(*) n ${base}
  AND EXISTS (SELECT 1 FROM anime_sources s WHERE s.anime_id = a.id)`);
console.log("  punya anime_sources:", withSource.rows[0]?.n);

const bySource = await client.execute(`SELECT s.source_key, COUNT(DISTINCT a.id) n
  FROM anime a JOIN anime_sources s ON s.anime_id = a.id
  WHERE a.publication_status = 'HIDDEN'
    AND (TRIM(COALESCE(a.title, '')) = '' OR TRIM(COALESCE(a.poster_url, '')) = '')
  GROUP BY s.source_key ORDER BY n DESC`);
console.table(bySource.rows);

const queuedDetail = await client.execute(`SELECT COUNT(DISTINCT a.id) n
  FROM anime a JOIN anime_sources s ON s.anime_id = a.id
  WHERE a.publication_status = 'HIDDEN'
    AND (TRIM(COALESCE(a.title, '')) = '' OR TRIM(COALESCE(a.poster_url, '')) = '')
    AND EXISTS (SELECT 1 FROM jobs j WHERE j.type='detail' AND j.status IN ('QUEUED','RUNNING')
      AND j.source_key = s.source_key
      AND j.payload LIKE '%' || s.source_anime_key || '%')`);
console.log("  punya job detail QUEUED/RUNNING:", queuedDetail.rows[0]?.n);

const noSource = await client.execute(`SELECT COUNT(*) n ${base}
  AND NOT EXISTS (SELECT 1 FROM anime_sources s WHERE s.anime_id = a.id)`);
console.log("  TANPA anime_sources:", noSource.rows[0]?.n);

client.close();

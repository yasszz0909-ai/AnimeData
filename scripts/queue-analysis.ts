import { createAnimeHubTursoClient } from "../src/lib/animehub/turso/client";

const client = createAnimeHubTursoClient();

async function q(sql: string, args: (string | number | null)[] = []) {
  return (await client.execute({ sql, args })).rows;
}

console.log("== Antrean QUEUED per sumber/tipe ==");
console.table(
  (await q(
    `SELECT source_key, type, COUNT(*) AS n FROM jobs WHERE status='QUEUED'
     GROUP BY source_key, type ORDER BY n DESC`,
  )).map((r) => ({ source: r.source_key, type: r.type, n: r.n })),
);

console.log("\n== Hasil verify terakhir (DONE/FAILED) per sumber ==");
console.table(
  (await q(
    `SELECT source_key, status, COUNT(*) AS n FROM jobs
     WHERE type='verify' AND status IN ('DONE','FAILED','QUEUED')
     GROUP BY source_key, status ORDER BY source_key, status`,
  )).map((r) => ({ source: r.source_key, status: r.status, n: r.n })),
);

console.log("\n== Job verify yang masih RUNNING (lease owner) ==");
console.table(
  (await q(
    `SELECT source_key, COUNT(*) AS n, MIN(lease_until) AS min_lease, MAX(lease_until) AS max_lease
     FROM jobs WHERE status='RUNNING' GROUP BY source_key`,
  )).map((r) => ({ source: r.source_key, n: r.n, min: r.min_lease, max: r.max_lease })),
);

console.log("\n== Anime HIDDEN yang punya episode VERIFIED (harus jadi PLAYABLE) ==");
console.table(
  (await q(
    `SELECT COUNT(*) AS n FROM anime a
     WHERE a.publication_status='HIDDEN'
       AND EXISTS (SELECT 1 FROM episodes e WHERE e.anime_id = a.id AND e.status='VERIFIED')`,
  )).map((r) => ({ n: r.n })),
);

console.log("\n== Stream per mode (aktif) ==");
console.table(
  (await q(
    `SELECT playback_mode, COUNT(*) AS n FROM streams WHERE stale_at IS NULL GROUP BY playback_mode`,
  )).map((r) => ({ mode: r.playback_mode, n: r.n })),
);

client.close();

/**
 * Gabungkan entri anime duplikat (judul + tahun sama) menjadi satu katalog.
 *
 * Aturan:
 *  - Kanonik dipilih: PLAYABLE lebih dulu, lalu yang punya lebih banyak
 *    episode terverifikasi, lalu yang paling tua (created_at).
 *  - Episode duplikat dipindahkan ke kanonik bila nomornya belum ada;
 *    bila sudah ada, stream & sumbernya digabung ke episode kanonik.
 *  - Setelah dipindahkan, baris anime duplikat dihapus.
 *
 * Pemakaian:
 *   npx tsx scripts/merge-duplicates.ts            (uji coba / dry-run)
 *   npx tsx scripts/merge-duplicates.ts --apply     (jalankan sungguhan)
 *   MERGE_LIMIT=300 npx tsx ...                     (batasi jumlah grup/run)
 */
import { createAnimeHubTursoClient } from "../src/lib/animehub/turso/client";
import { ensureTursoSchema } from "../src/lib/animehub/turso/schema";

const apply = process.argv.includes("--apply");
const limit = Math.max(1, Number(process.env.MERGE_LIMIT ?? 300));

type AnimeRow = {
  id: string;
  title: string;
  publication_status: string;
  created_at: number;
  verified_episode_count: number | null;
  regular_episode_count: number | null;
  total_episodes: number | null;
};

const client = createAnimeHubTursoClient();
await ensureTursoSchema(client);

const groups = await client.execute({
  sql: `SELECT LOWER(TRIM(title)) AS t, COALESCE(year, 0) AS y, COUNT(*) AS c
        FROM anime GROUP BY 1, 2 HAVING COUNT(*) > 1
        ORDER BY c DESC LIMIT ?`,
  args: [limit],
});

let groupsSeen = 0;
let mergedTitles = 0;
let movedEpisodes = 0;
let mergedEpisodes = 0;

for (const row of groups.rows as unknown as Array<{ t: string; y: number }>) {
  groupsSeen += 1;
  const members = await client.execute({
    sql: `SELECT id, title, publication_status, created_at,
                 verified_episode_count, regular_episode_count, total_episodes
          FROM anime WHERE LOWER(TRIM(title)) = ? AND COALESCE(year, 0) = ?
          ORDER BY created_at ASC`,
    args: [row.t, row.y],
  });

  const list = members.rows as unknown as AnimeRow[];
  if (list.length < 2) continue;

  const score = (a: AnimeRow) => [
    a.publication_status === "PLAYABLE" ? 1 : 0,
    a.verified_episode_count ?? 0,
    a.regular_episode_count ?? 0,
  ];
  const canonical = [...list].sort((a, b) => {
    const [pa, va, ra] = score(a);
    const [pb, vb, rb] = score(b);
    return pb - pa || vb - va || rb - ra || a.created_at - b.created_at;
  })[0];

  for (const duplicate of list) {
    if (duplicate.id === canonical.id) continue;
    mergedTitles += 1;

    const dupEpisodes = await client.execute({
      sql: `SELECT id, episode_key, number FROM episodes WHERE anime_id = ?`,
      args: [duplicate.id],
    });

    if (!apply) continue;

    for (const ep of dupEpisodes.rows as unknown as Array<{ id: string; episode_key: string | null; number: number | null }>) {
      const existing = await client.execute({
        sql: `SELECT id FROM episodes
              WHERE anime_id = ? AND (
                episode_key = ? OR (? IS NOT NULL AND number = ?)
              ) LIMIT 1`,
        args: [canonical.id, ep.episode_key, ep.number, ep.number],
      });

      const target = existing.rows[0]?.id as string | undefined;
      if (!target) {
        await client.execute({
          sql: `UPDATE episodes SET anime_id = ? WHERE id = ?`,
          args: [canonical.id, ep.id],
        });
        await client.execute({
          sql: `UPDATE episode_sources SET anime_id = ? WHERE episode_id = ?`,
          args: [canonical.id, ep.id],
        });
        await client.execute({
          sql: `UPDATE streams SET anime_id = ? WHERE episode_id = ?`,
          args: [canonical.id, ep.id],
        });
        movedEpisodes += 1;
      } else {
        await client.execute({
          sql: `UPDATE streams SET episode_id = ?, anime_id = ? WHERE episode_id = ?`,
          args: [target, canonical.id, ep.id],
        });
        await client.execute({
          sql: `UPDATE episode_sources SET episode_id = ?, anime_id = ? WHERE episode_id = ?`,
          args: [target, canonical.id, ep.id],
        });
        await client.execute({
          sql: `DELETE FROM episodes WHERE id = ?`,
          args: [ep.id],
        });
        mergedEpisodes += 1;
      }
    }

    await client.execute({
      sql: `UPDATE anime_sources SET anime_id = ? WHERE anime_id = ?`,
      args: [canonical.id, duplicate.id],
    });

    await client.execute({
      sql: `DELETE FROM jobs
            WHERE json_extract(payload, '$.animeId') = ?
              AND status IN ('QUEUED', 'RETRY', 'FAILED')`,
      args: [duplicate.id],
    });

    await client.execute({
      sql: `DELETE FROM anime WHERE id = ?`,
      args: [duplicate.id],
    });
  }

  if (apply) {
    await client.execute({
      sql: `UPDATE anime SET
              regular_episode_count = (
                SELECT COUNT(*) FROM episodes WHERE anime_id = anime.id AND is_special = 0
              ),
              verified_episode_count = (
                SELECT COUNT(*) FROM episodes
                WHERE anime_id = anime.id AND is_special = 0 AND status = 'VERIFIED'
              ),
              updated_at = ?
            WHERE id = ?`,
      args: [Date.now(), canonical.id],
    });
  }
}

console.log(
  JSON.stringify({
    apply,
    groupsSeen,
    mergedTitles,
    movedEpisodes,
    mergedEpisodes,
  }),
);

client.close();

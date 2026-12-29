import { createAnimeHubTursoClient } from "../src/lib/animehub/turso/client";

const client = createAnimeHubTursoClient();

async function scalar(sql: string, args: (string | number | null)[] = []): Promise<number> {
  const result = await client.execute({ sql, args });
  return Number(result.rows[0]?.value ?? 0);
}

async function main(): Promise<void> {
  console.log("Jumlah baris:");
  const counts = {
    anime: await scalar("SELECT COUNT(*) AS value FROM anime"),
    animeSources: await scalar("SELECT COUNT(*) AS value FROM anime_sources"),
    episodes: await scalar("SELECT COUNT(*) AS value FROM episodes"),
    episodeSources: await scalar("SELECT COUNT(*) AS value FROM episode_sources"),
    streams: await scalar("SELECT COUNT(*) AS value FROM streams"),
    jobs: await scalar("SELECT COUNT(*) AS value FROM jobs"),
    animeFts: await scalar("SELECT COUNT(*) AS value FROM anime_fts"),
  };
  console.table(counts);

  console.log("\nStatus publikasi:");
  const publication = await client.execute(
    "SELECT publication_status, COUNT(*) AS count FROM anime GROUP BY publication_status ORDER BY count DESC",
  );
  console.table(publication.rows);

  console.log("\nStatus job:");
  const jobStatus = await client.execute(
    "SELECT status, COUNT(*) AS count FROM jobs GROUP BY status ORDER BY count DESC",
  );
  console.table(jobStatus.rows);

  console.log("\nStatus episode:");
  const episodeStatus = await client.execute(
    "SELECT status, COUNT(*) AS count FROM episodes GROUP BY status ORDER BY count DESC",
  );
  console.table(episodeStatus.rows);

  console.log("\nVersi katalog:", await scalar("SELECT version AS value FROM catalog_version WHERE id = 1"));

  const integrity = await client.execute("PRAGMA integrity_check");
  console.log("integrity_check:", integrity.rows[0]?.integrity_check ?? "unknown");

  try {
    const foreignKeys = await client.execute("PRAGMA foreign_key_check");
    console.log("foreign_key_check violations:", foreignKeys.rows.length);
  } catch {
    console.log("foreign_key_check: tidak tersedia pada koneksi ini");
  }

  console.log("\nFTS 'naruto':", await scalar(
    "SELECT COUNT(*) AS value FROM anime_fts WHERE anime_fts MATCH ?",
    ["naruto"],
  ));
  console.log("FTS 'one piece':", await scalar(
    "SELECT COUNT(*) AS value FROM anime_fts WHERE anime_fts MATCH ?",
    ['"one" AND "piece"'],
  ));

  const top = await client.execute(
    `SELECT id, slug, title, total_episodes, verified_episode_count, updated_at
     FROM anime WHERE publication_status = 'PLAYABLE'
     ORDER BY updated_at DESC, id DESC LIMIT 5`,
  );
  console.log("\n5 judul PLAYABLE terbaru:");
  console.table(top.rows.map((row) => ({
    slug: String(row.slug),
    title: String(row.title),
    total: row.total_episodes,
    verified: row.verified_episode_count,
  })));

  const sampleSlug = "shy-2nd-season";
  const anime = await client.execute({
    sql: `SELECT id, slug, title, total_episodes, verified_episode_count, publication_status
          FROM anime WHERE slug = ?`,
    args: [sampleSlug],
  });
  if (anime.rows.length > 0) {
    const sample = anime.rows[0]!;
    console.log(`\nContoh ${sampleSlug}:`, {
      title: sample.title,
      publicationStatus: sample.publication_status,
      totalEpisodes: sample.total_episodes,
      verifiedEpisodeCount: sample.verified_episode_count,
    });

    const episodes = await client.execute({
      sql: `SELECT id, episode_key, number, is_special, status
            FROM episodes WHERE anime_id = ? AND status = 'VERIFIED'
            ORDER BY CASE WHEN number IS NULL THEN 1 ELSE 0 END, number ASC, episode_key ASC`,
      args: [String(sample.id)],
    });
    console.log("episode VERIFIED:", episodes.rows.length);
    console.table(episodes.rows.slice(0, 15).map((row) => ({
      number: row.number,
      special: row.is_special,
      key: row.episode_key,
      status: row.status,
    })));

    const streams = await client.execute({
      sql: `SELECT COUNT(*) AS count FROM streams
            WHERE anime_id = ? AND stale_at IS NULL`,
      args: [String(sample.id)],
    });
    console.log("stream aktif:", Number(streams.rows[0]?.count ?? 0));
  }
}

main()
  .then(() => client.close())
  .catch((error) => {
    client.close();
    console.error(error instanceof Error ? error.message : "Verifikasi gagal");
    process.exitCode = 1;
  });

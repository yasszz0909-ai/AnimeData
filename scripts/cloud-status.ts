import { createAnimeHubTursoClient } from "../src/lib/animehub/turso/client";

const client = createAnimeHubTursoClient();

async function rows(sql: string, args: (string | number | null)[] = []) {
  const r = await client.execute({ sql, args });
  return r.rows;
}

const shyId = String(
  (
    await rows(
      "SELECT id FROM anime WHERE slug = ?",
      ["shy-2nd-season"],
    )
  )[0]?.id ?? "",
);

const out = {
  publikasi: (await rows("SELECT publication_status, COUNT(*) AS n FROM anime GROUP BY publication_status ORDER BY n DESC")).map((r) => `${r.publication_status}: ${r.n}`),
  jobs: (await rows("SELECT status, type, COUNT(*) AS n FROM jobs GROUP BY status, type ORDER BY n DESC")).map((r) => `${r.status}/${r.type}: ${r.n}`),
  episodeStatus: (await rows("SELECT status, COUNT(*) AS n FROM episodes GROUP BY status ORDER BY n DESC")).map((r) => `${r.status}: ${r.n}`),
  versi: (await rows("SELECT version FROM catalog_version"))[0]?.version,
  shy: shyId
    ? (await rows(
        `SELECT episode_key, number, status FROM episodes WHERE anime_id = ? ORDER BY number`,
        [shyId],
      )).map((r) => `${r.episode_key}:${r.status}`)
    : [],
  shyVerified: (await rows("SELECT verified_episode_count AS v FROM anime WHERE slug = ?", ["shy-2nd-season"]))[0]?.v,
};

console.log(JSON.stringify(out, null, 2));
client.close();

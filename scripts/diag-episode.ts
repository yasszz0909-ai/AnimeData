import { createAnimeHubTursoClient } from "../src/lib/animehub/turso/client";

const slug = process.argv[2] ?? "shy-2nd-season";
const client = createAnimeHubTursoClient();

const anime = (await client.execute({
  sql: "SELECT id FROM anime WHERE slug = ?",
  args: [slug],
})).rows[0];
const animeId = String(anime.id);

const jobs = await client.execute({
  sql: `SELECT id, source_key, status, attempts, payload FROM jobs
        WHERE type = 'verify' AND payload LIKE ? AND status <> 'DONE'`,
  args: [`%${animeId}%`],
});

for (const row of jobs.rows) {
  const payload = JSON.parse(String(row.payload)) as { sourceEpisodeUrl?: string; episodeId?: string };
  const url = payload.sourceEpisodeUrl ?? "";
  let label = "(invalid)";
  try {
    const u = new URL(url);
    label = `${u.hostname}${u.pathname}`;
  } catch {}
  process.stdout.write(`${row.source_key} ${row.status} ${String(payload.episodeId).slice(0, 8)} ${label} -> `);
  try {
    const started = Date.now();
    const res = await fetch(url, {
      headers: {
        "user-agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36",
        accept: "text/html,application/xhtml+xml",
      },
    });
    const text = await res.text();
    console.log(`status=${res.status} bytes=${text.length} ms=${Date.now() - started}`);
  } catch (error) {
    const cause = (error as { cause?: { code?: string; message?: string } })?.cause;
    console.log(`ERR ${error instanceof Error ? error.message : String(error)} code=${cause?.code ?? "-"} cause=${cause?.message ?? "-"}`);
  }
  await new Promise((r) => setTimeout(r, 800));
}

client.close();

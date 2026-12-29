/**
 * Ringkasan antrean jobs + kondisi stream untuk workflow.
 *
 * Env:
 *   QUEUE_OUT  path JSON (default .health/queue-report.json)
 */
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createAnimeHubTursoClient } from "../src/lib/animehub/turso/client";

type Row = Record<string, unknown>;

function num(value: unknown): number {
  return Number(value ?? 0);
}

async function main() {
  const client = createAnimeHubTursoClient();
  const outPath = process.env.QUEUE_OUT || join(process.cwd(), ".health", "queue-report.json");

  const jobRows = await client.execute(
    `SELECT type, status, COUNT(*) AS n FROM jobs GROUP BY type, status ORDER BY type, status`,
  );
  const playable = await client.execute(
    `SELECT COUNT(*) AS n FROM anime WHERE publication_status = 'PLAYABLE'
       AND COALESCE(content_policy, 'allowed') <> 'blocked'`,
  );
  const expired = await client.execute({
    sql: `SELECT COUNT(*) AS n FROM streams s
          JOIN anime a ON a.id = s.anime_id
          WHERE a.publication_status = 'PLAYABLE'
            AND COALESCE(a.content_policy, 'allowed') <> 'blocked'
            AND s.playback_mode = 'direct'
            AND s.embed_url IS NULL
            AND s.stale_at IS NULL
            AND s.expires_at IS NOT NULL AND s.expires_at < ?`,
    args: [Date.now()],
  });

  client.close();

  const jobsByType: Record<string, Record<string, number>> = {};
  for (const raw of jobRows.rows as Row[]) {
    const type = String(raw.type ?? "unknown");
    const status = String(raw.status ?? "unknown");
    jobsByType[type] ??= {};
    jobsByType[type][status] = num(raw.n);
  }

  const report = {
    at: new Date().toISOString(),
    playable: num(playable.rows[0]?.n),
    expiredDirectWithoutEmbed: num(expired.rows[0]?.n),
    jobsByType,
  };

  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, JSON.stringify(report, null, 2));

  const lines: string[] = [];
  lines.push("## AnimeHub queue report");
  lines.push(`- Playable: **${report.playable}**`);
  lines.push(`- Stream direct kedaluwarsa tanpa embed: **${report.expiredDirectWithoutEmbed}**`);
  for (const [type, buckets] of Object.entries(jobsByType)) {
    const parts = Object.entries(buckets)
      .map(([status, n]) => `${status}=${n}`)
      .join(", ");
    lines.push(`- jobs ${type}: ${parts}`);
  }

  const markdown = lines.join("\n") + "\n";
  console.log(markdown);
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, markdown);
  }
}

await main();

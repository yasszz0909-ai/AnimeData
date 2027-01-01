/**
 * Diagnosa jalur verify untuk satu sumber: jalankan adapter asli pada beberapa
 * job verify QUEUED lalu cetak setiap tahap + hasil/error-nya.
 *
 * Usage: npx tsx scripts/diag-verify.ts <sourceKey> [limit]
 */
import { createAnimeHubTursoClient } from "../src/lib/animehub/turso/client";
import { canonicalSourceUrl } from "../src/lib/animehub/config";
import { createAdapter } from "../src/sources";

const sourceKey = (process.argv[2] ?? "").trim();
const limit = Math.max(1, Math.min(10, Number(process.argv[3] ?? 2)));
if (!sourceKey) {
  console.error("sourceKey wajib");
  process.exit(1);
}

const adapter = createAdapter(sourceKey);
if (!adapter) {
  console.error(`Adapter tidak dikenal: ${sourceKey}`);
  process.exit(1);
}

const client = createAnimeHubTursoClient();
const result = await client.execute({
  sql: `SELECT id, payload, attempts, last_error FROM jobs
        WHERE type = 'verify' AND status = 'QUEUED' AND source_key = ?
        ORDER BY next_run_at ASC LIMIT ?`,
  args: [sourceKey, limit],
});
console.log(`Kandidat verify ${sourceKey}: ${result.rows.length}`);

for (const row of result.rows) {
  const payload = JSON.parse(String(row.payload ?? "{}")) as {
    sourceEpisodeUrl?: string;
    animeId?: string;
    episodeId?: string;
  };
  console.log(
    `\n=== job ${row.id} attempts=${row.attempts} last_error=${String(row.last_error ?? "-")}`
  );
  console.log(`url: ${payload.sourceEpisodeUrl ?? "(kosong)"}`);
  if (!payload.sourceEpisodeUrl) continue;
  try {
    const resolution = await adapter.resolveEpisodeStream(
      payload.sourceEpisodeUrl,
      (stage) => console.log(`  [tahap] ${stage}`)
    );
    console.log(
      `  OK mode=${resolution.playbackMode ?? "direct"} server=${resolution.server} ` +
        `mediaHost=${safeHost(resolution.mediaUrl)} embedHost=${safeHost(resolution.embedUrl)}`
    );
  } catch (error) {
    const err = error as Error & { status?: number | null };
    console.log(
      `  GAGAL ${err?.name ?? "Error"}: ${err?.message ?? String(error)} status=${err?.status ?? "-"}`
    );
  }

  // Cuplikan HTML mentah untuk menilai apakah halaman berisi player atau
  // halaman tantangan Cloudflare / markup yang berubah.
  const probeUrl = async (label: string, target: string) => {
    try {
      const response = await fetch(target, {
        headers: {
          "user-agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36",
        },
        signal: AbortSignal.timeout(25_000),
      });
      const html = await response.text();
      const title = (html.match(/<title>([\s\S]*?)<\/title>/i)?.[1] ?? "").trim().slice(0, 90);
      console.log(
        `  [html:${label}] status=${response.status} bytes=${html.length} ` +
          `streamUrl=${/streamUrl/.test(html)} iframe=${/<iframe/i.test(html)} ` +
          `cf=${/just a moment|__cf_chl_|challenge-platform/i.test(html)} title="${title}"`
      );
      const at = html.indexOf("streamUrl");
      if (at >= 0) {
        console.log(`  [snippet:${label}] ${html.slice(at, at + 400).replace(/\s+/g, " ")}`);
      }
    } catch (error) {
      console.log(`  [html:${label}] gagal: ${(error as Error).message}`);
    }
  };

  await probeUrl("asli", payload.sourceEpisodeUrl);
  const canonical = canonicalSourceUrl(sourceKey, payload.sourceEpisodeUrl);
  if (canonical !== payload.sourceEpisodeUrl) {
    await probeUrl("kanonik", canonical);
  }
}

function safeHost(value: string | undefined | null): string {
  if (!value) return "-";
  try {
    return new URL(value).hostname;
  } catch {
    return "(invalid)";
  }
}

client.close();

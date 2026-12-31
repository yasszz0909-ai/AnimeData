/**
 * Playback health check (release gate).
 *
 * Samples PLAYABLE titles, picks one verified stream per title, and probes the
 * production playback endpoint with a small Range request. This measures what a
 * real viewer would get, not just what the database says.
 *
 * Env:
 *   HEALTH_BASE_URL   production base URL (default https://yas-hub-two.vercel.app)
 *   HEALTH_SAMPLE     number of titles to sample (default 50)
 *   HEALTH_CONCURRENCY parallel probes (default 4)
 *   HEALTH_TIMEOUT_MS per-probe timeout in ms (default 30000)
 *   HEALTH_SLUG       test one title by slug instead of sampling
 *   HEALTH_OUT        report path (default .health/playback-health.json)
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createAnimeHubTursoClient } from "../src/lib/animehub/turso/client";

interface Target {
  animeId: string;
  slug: string;
  title: string;
  streamId: string | null;
  sourceKey: string | null;
  playbackMode: "direct" | "embed";
  embedUrl: string | null;
}

interface ProbeResult extends Target {
  ok: boolean;
  status?: number;
  contentType?: string;
  latencyMs?: number;
  /** Apakah kontainer yang dikirim memuat track audio (mp4a / handler soun). */
  audio?: "present" | "missing" | "unknown";
  error?: string;
}

const base = (process.env.HEALTH_BASE_URL || "https://yas-hub-two.vercel.app").replace(/\/+$/, "");
const sample = Math.max(1, Number(process.env.HEALTH_SAMPLE || 50));
const concurrency = Math.max(1, Math.min(16, Number(process.env.HEALTH_CONCURRENCY || 4)));
const timeoutMs = Math.max(5000, Number(process.env.HEALTH_TIMEOUT_MS || 30000));
const slugFilter = process.env.HEALTH_SLUG?.trim() || null;
const outPath = process.env.HEALTH_OUT || join(process.cwd(), ".health", "playback-health.json");

const client = createAnimeHubTursoClient();

async function main() {
  const countResult = await client.execute({
    sql: `SELECT COUNT(*) AS n FROM anime
          WHERE publication_status = 'PLAYABLE'
            AND COALESCE(content_policy, 'allowed') <> 'blocked'`,
    args: [],
  });
  const totalPlayable = Number(countResult.rows[0]?.n ?? 0);

  const targetResult = await client.execute({
    sql: `SELECT anime_id, slug, title, stream_id, source_key, playback_mode, embed_url FROM (
            SELECT a.id AS anime_id, a.slug AS slug, a.title AS title,
                   s.id AS stream_id, s.source_key AS source_key,
                   s.playback_mode AS playback_mode, s.embed_url AS embed_url,
                   ROW_NUMBER() OVER (
                     PARTITION BY a.id
                     ORDER BY e.number ASC, s.verified_at DESC, s.id DESC
                   ) AS rn
            FROM anime a
            JOIN streams s ON s.anime_id = a.id AND s.stale_at IS NULL
            JOIN episodes e ON e.id = s.episode_id AND e.status = 'VERIFIED'
            WHERE a.publication_status = 'PLAYABLE'
              AND COALESCE(a.content_policy, 'allowed') <> 'blocked'
              ${slugFilter ? "AND a.slug = ?" : ""}
          )
          WHERE rn = 1
          ORDER BY RANDOM()
          LIMIT ?`,
    args: slugFilter ? [slugFilter, sample] : [sample],
  });

  const targets: Target[] = targetResult.rows.map((row) => ({
    animeId: String(row.anime_id),
    slug: String(row.slug),
    title: String(row.title),
    streamId: row.stream_id ? String(row.stream_id) : null,
    sourceKey: row.source_key ? String(row.source_key) : null,
    playbackMode: String(row.playback_mode ?? "direct") === "embed" ? "embed" : "direct",
    embedUrl: row.embed_url ? String(row.embed_url) : null,
  }));

  const results: ProbeResult[] = new Array(targets.length);
  let cursor = 0;

  async function worker() {
    while (true) {
      const index = cursor++;
      if (index >= targets.length) return;
      results[index] = await probe(targets[index]);
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, targets.length) }, worker));

  const tested = results.length;
  const okCount = results.filter((r) => r.ok).length;
  const rate = tested ? okCount / tested : 0;

  const bySource: Record<string, { tested: number; ok: number; rate: number }> = {};
  for (const r of results) {
    const key = r.sourceKey ?? "unknown";
    const bucket = (bySource[key] ??= { tested: 0, ok: 0, rate: 0 });
    bucket.tested += 1;
    if (r.ok) bucket.ok += 1;
  }
  for (const bucket of Object.values(bySource)) {
    bucket.rate = bucket.tested ? bucket.ok / bucket.tested : 0;
  }

  const report = {
    at: new Date().toISOString(),
    base,
    totalPlayable,
    tested,
    ok: okCount,
    failed: tested - okCount,
    successRate: rate,
    audioMissing: results.filter((r) => r.audio === "missing").length,
    bySource,
    failures: results.filter((r) => !r.ok),
  };

  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, JSON.stringify(report, null, 2));

  console.log(
    JSON.stringify(
      {
        base,
        totalPlayable,
        tested,
        ok: okCount,
        failed: tested - okCount,
        successRate: `${(rate * 100).toFixed(1)}%`,
        bySource,
        report: outPath,
      },
      null,
      2,
    ),
  );

  if (report.failures.length > 0) {
    console.log("--- failures (max 20) ---");
    for (const f of report.failures.slice(0, 20)) {
      console.log(
        `${f.slug} | stream=${f.streamId ?? "-"} | source=${f.sourceKey ?? "-"} | status=${f.status ?? "-"} | ${f.error ?? f.contentType ?? ""}`,
      );
    }
  }
}

function isTransientFetchError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return /fetch failed|EAI_AGAIN|ECONNRESET|UND_ERR/i.test(error.message) ||
    /fetch failed|EAI_AGAIN|ECONNRESET|UND_ERR/i.test(String((error as { cause?: unknown }).cause ?? ""));
}

async function probe(target: Target, attempt = 1): Promise<ProbeResult> {
  if (!target.streamId) {
    return { ...target, ok: false, error: "tidak ada stream terverifikasi" };
  }

  if (target.playbackMode === "embed") {
    if (!target.embedUrl) {
      return { ...target, ok: false, error: "embed tanpa embedUrl" };
    }
    return probeEmbed(target);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const startedAt = Date.now();
  try {
    const response = await fetch(`${base}/api/animehub/stream/${target.streamId}`, {
      headers: {
        Range: "bytes=0-1023",
        Accept: "video/mp4,video/webm,*/*;q=0.8",
      },
      redirect: "follow",
      signal: controller.signal,
    });
    const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
    // We only need the response head; do not download the video.
    await response.body?.cancel().catch(() => undefined);

    const isVideo =
      contentType.startsWith("video/") ||
      contentType.includes("mpegurl") ||
      contentType.includes("mpegURL".toLowerCase());
    const audio = isVideo ? await probeAudio(target.streamId, controller.signal) : "unknown";
    // Stream tanpa audio dianggap rusak: penonton hanya akan melihat gambar bisu.
    const ok = (response.status === 200 || response.status === 206) && isVideo && audio !== "missing";

    return {
      ...target,
      ok,
      status: response.status,
      contentType,
      latencyMs: Date.now() - startedAt,
      audio,
      error: ok
        ? undefined
        : audio === "missing"
          ? "container tanpa track audio"
          : `status ${response.status}, content-type ${contentType || "-"}`,
    };
  } catch (error) {
    if (attempt < 3 && isTransientFetchError(error)) {
      await new Promise((resolve) => setTimeout(resolve, 400 * attempt));
      return probe(target, attempt + 1);
    }
    return {
      ...target,
      ok: false,
      latencyMs: Date.now() - startedAt,
      error: error instanceof Error ? error.name + ": " + error.message : String(error),
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Periksa apakah kontainer MP4 memuat track audio. Cukup baca bagian awal
 * (atom moov) lalu cari handler "soun" atau codec "mp4a".
 */
async function probeAudio(
  streamId: string,
  signal: AbortSignal,
): Promise<"present" | "missing" | "unknown"> {
  try {
    const response = await fetch(`${base}/api/animehub/stream/${streamId}`, {
      headers: { Range: "bytes=0-524287", Accept: "video/*,*/*;q=0.8" },
      redirect: "follow",
      signal,
    });
    if (response.status !== 200 && response.status !== 206) {
      await response.body?.cancel().catch(() => undefined);
      return "unknown";
    }
    const buffer = Buffer.from(await response.arrayBuffer());
    const head = buffer.subarray(0, Math.min(buffer.length, 524288));
    const text = head.toString("latin1");
    if (text.includes("soun") || text.includes("mp4a")) return "present";
    // Tanpa moov di awal, belum bisa dipastikan.
    return text.includes("moov") ? "missing" : "unknown";
  } catch {
    return "unknown";
  }
}

async function probeEmbed(target: Target, attempt = 1): Promise<ProbeResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const startedAt = Date.now();
  try {
    const response = await fetch(target.embedUrl!, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36",
        Accept: "text/html,application/xhtml+xml,*/*;q=0.8",
      },
      redirect: "follow",
      signal: controller.signal,
    });
    const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
    await response.body?.cancel().catch(() => undefined);
    const ok = response.status >= 200 && response.status < 400;
    return {
      ...target,
      ok,
      status: response.status,
      contentType,
      latencyMs: Date.now() - startedAt,
      error: ok ? undefined : `embed status ${response.status}`,
    };
  } catch (error) {
    if (attempt < 3 && isTransientFetchError(error)) {
      await new Promise((resolve) => setTimeout(resolve, 400 * attempt));
      return probeEmbed(target, attempt + 1);
    }
    return {
      ...target,
      ok: false,
      latencyMs: Date.now() - startedAt,
      error: error instanceof Error ? error.name + ": " + error.message : String(error),
    };
  } finally {
    clearTimeout(timer);
  }
}

await main();
client.close();

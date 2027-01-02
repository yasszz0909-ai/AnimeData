/**
 * Antrekan job `detail` dari sitemap sumber.
 *
 * Halaman listing hanya memuat sebagian katalog (mis. Samehadaku: halaman
 * /anime/page/100/ sudah 404), sedangkan sitemap anime memuat seluruh judul.
 * Skrip ini membandingkan slug di sitemap dengan slug yang sudah tertaut di
 * `anime_sources`, lalu mengantrekan job detail untuk yang belum ada.
 *
 * Pemakaian:
 *   npx tsx scripts/queue-sitemap-discovery.ts            (dry-run)
 *   npx tsx scripts/queue-sitemap-discovery.ts --apply    (antrekan)
 *
 * Env:
 *   SITEMAP_SOURCES   daftar sumber dipisah koma (default: samehadaku)
 *   SITEMAP_LIMIT     batas job baru per run (default: 500)
 */
import { randomBytes } from "node:crypto";

import { createAnimeHubTursoClient } from "../src/lib/animehub/turso/client";
import { ensureTursoSchema } from "../src/lib/animehub/turso/schema";
import { SOURCE_BASE_URLS } from "../src/lib/animehub/config";

const apply = process.argv.includes("--apply");
const limit = Math.max(1, Number(process.env.SITEMAP_LIMIT ?? 500));
const sources = (process.env.SITEMAP_SOURCES ?? "samehadaku")
  .split(/[,\s]+/)
  .map((value) => value.trim().toLowerCase())
  .filter(Boolean);

const client = createAnimeHubTursoClient();
await ensureTursoSchema(client);

const now = Date.now();
let totalQueued = 0;

for (const sourceKey of sources) {
  const baseUrl = (SOURCE_BASE_URLS as Record<string, string | undefined>)[sourceKey];
  if (!baseUrl) {
    console.log(JSON.stringify({ sourceKey, skipped: "tanpa base URL" }));
    continue;
  }

  let xml = "";
  try {
    const response = await fetch(new URL("/anime-sitemap.xml", baseUrl), {
      signal: AbortSignal.timeout(30_000),
      headers: {
        "user-agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36",
        accept: "application/xml,text/xml,*/*",
      },
    });
    if (!response.ok) {
      console.log(JSON.stringify({ sourceKey, error: `sitemap HTTP ${response.status}` }));
      continue;
    }
    xml = await response.text();
  } catch (error) {
    console.log(
      JSON.stringify({
        sourceKey,
        error: error instanceof Error ? error.message.slice(0, 160) : String(error).slice(0, 160),
      }),
    );
    continue;
  }

  const slugs = new Set<string>();
  for (const match of xml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/g)) {
    const loc = match[1];
    // Hanya halaman anime: /anime/<slug>/ (bukan /anime/ atau /anime/page/N)
    const found = loc.match(/\/anime\/([^/?#]+)\/?$/);
    if (!found) continue;
    const slug = found[1].trim();
    if (!slug || slug === "page") continue;
    slugs.add(slug);
  }

  const existingResult = await client.execute({
    sql: `SELECT source_anime_key FROM anime_sources WHERE source_key = ?`,
    args: [sourceKey],
  });
  const existing = new Set(
    (existingResult.rows as unknown as Array<{ source_anime_key: string }>).map(
      (row) => row.source_anime_key,
    ),
  );

  const missing = [...slugs].filter((slug) => !existing.has(slug));

  console.log(
    JSON.stringify({
      sourceKey,
      sitemapSlugs: slugs.size,
      linked: existing.size,
      missing: missing.length,
      sample: missing.slice(0, 5),
    }),
  );

  if (!apply) continue;

  for (const slug of missing) {
    if (totalQueued >= limit) break;
    const res = await client.execute({
      sql: `INSERT INTO jobs (
              id, source_key, type, status, payload, dedupe_key, attempts,
              next_run_at, created_at, updated_at
            ) VALUES (?,?,?,?,?,?,?,?,?,?)
            ON CONFLICT(dedupe_key) DO NOTHING
            RETURNING id`,
      args: [
        `jb${randomBytes(12).toString("hex")}`,
        sourceKey,
        "detail",
        "QUEUED",
        JSON.stringify({ sourceAnimeKey: slug, fallbackStatus: "COMPLETED" }),
        `detail:${sourceKey}:${slug}`,
        0,
        now,
        now,
        now,
      ],
    });
    if (res.rows.length > 0) totalQueued += 1;
  }
}

console.log(
  JSON.stringify({ mode: apply ? "apply" : "dry-run", queued: totalQueued, limit }),
);
if (!apply) console.log("Dry run. Tambahkan --apply untuk mengantrekan job.");

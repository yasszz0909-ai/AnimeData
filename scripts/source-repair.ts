/**
 * AnimeData source auto repair.
 *
 * Tugasnya menjaga domain & antrean tiap sumber tetap sehat, 100% otomatis:
 *   1. Probe base URL tiap sumber (ikuti redirect).
 *   2. Bila domain pindah (redirect ke host lain) atau domain mati/blokir,
 *      coba kandidat domain dari `baseUrlCandidates` di branch `config`.
 *   3. Tulis base URL baru ke `runtime.json` (branch `config`) sehingga
 *      workflow collect memakainya pada run berikutnya.
 *   4. Sumber yang sembuh: job FAILED-nya diantrekan ulang.
 *   5. Tulis laporan `.health/source-repair.json` + ringkasan langkah.
 *
 * Env:
 *   GITHUB_TOKEN, GITHUB_REPOSITORY
 *   SOURCE_REPAIR_DRY_RUN=1   hanya lapor, tanpa menulis apa pun
 *   SOURCE_REPAIR_LIMIT       batas job yang diantrekan ulang (default 200)
 *
 * DB opsional: bila TURSO_DATABASE_URL ada, job FAILED ikut diantrekan ulang.
 */
import { mkdir, appendFile, writeFile } from "node:fs/promises";
import { createAnimeHubTursoClient } from "../src/lib/animehub/turso/client";

type Json = Record<string, any>;

const DRY_RUN = process.env.SOURCE_REPAIR_DRY_RUN === "1";
const REPO = process.env.GITHUB_REPOSITORY || "";
const TOKEN = process.env.GITHUB_TOKEN || "";
const API = process.env.GITHUB_API_URL || "https://api.github.com";
const LIMIT = Math.max(1, Number(process.env.SOURCE_REPAIR_LIMIT ?? 200));

/** Base URL bawaan per sumber (sama dengan src/lib/animehub/config.ts). */
const DEFAULT_BASE_URLS: Record<string, string> = {
  kuramanime: "https://v21.kuramanime.bet",
  kuronime: "https://kuronime.sbs",
  otakudesu: "https://otakudesu.host",
  oploverz: "https://oploverz.xin",
  samehadaku: "https://samehadaku.li",
};

const BRAND_MARKERS: Record<string, string[]> = {
  kuramanime: ["kuramanime"],
  kuronime: ["kuronime"],
  otakudesu: ["otakudesu"],
  oploverz: ["oploverz"],
  samehadaku: ["samehadaku"],
};

const headers: Record<string, string> = {
  Authorization: `Bearer ${TOKEN}`,
  Accept: "application/vnd.github+json",
  "X-GitHub-Api-Version": "2022-11-28",
  "User-Agent": "animedata-source-repair",
};

const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";

interface Probe {
  source: string;
  url: string;
  ok: boolean;
  status: number | null;
  finalUrl: string | null;
  reason: string;
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
}

async function probe(source: string, url: string): Promise<Probe> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20_000);
  try {
    const res = await fetch(url, {
      redirect: "follow",
      signal: controller.signal,
      headers: { "user-agent": BROWSER_UA, accept: "text/html,application/xhtml+xml" },
    });
    const body = (await res.text()).slice(0, 200_000);
    const markers = BRAND_MARKERS[source] ?? [source];
    const looksRight = markers.some((marker) => body.toLowerCase().includes(marker));
    const finalUrl = res.url || url;
    if (!res.ok) {
      return {
        source,
        url,
        ok: false,
        status: res.status,
        finalUrl,
        reason: `HTTP ${res.status}`,
      };
    }
    if (!looksRight) {
      return {
        source,
        url,
        ok: false,
        status: res.status,
        finalUrl,
        reason: "halaman tidak dikenali sebagai situs sumber",
      };
    }
    const moved = hostOf(finalUrl) !== hostOf(url);
    return {
      source,
      url,
      ok: true,
      status: res.status,
      finalUrl,
      reason: moved ? "redirect ke domain baru" : "ok",
    };
  } catch (error) {
    return {
      source,
      url,
      ok: false,
      status: null,
      finalUrl: null,
      reason: `gagal dihubungi: ${(error as Error).message}`,
    };
  } finally {
    clearTimeout(timer);
  }
}

async function readConfig(): Promise<{ config: Json; sha: string } | null> {
  const res = await fetch(`${API}/repos/${REPO}/contents/runtime.json?ref=config`, { headers });
  if (!res.ok) return null;
  try {
    const data = (await res.json()) as Json;
    const text = Buffer.from(String(data.content ?? ""), "base64").toString("utf8");
    return { config: JSON.parse(text.replace(/^\uFEFF/, "")) as Json, sha: String(data.sha ?? "") };
  } catch {
    return null;
  }
}

async function writeConfig(config: Json, sha: string, message: string): Promise<boolean> {
  const res = await fetch(`${API}/repos/${REPO}/contents/runtime.json`, {
    method: "PUT",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({
      message,
      content: Buffer.from(`${JSON.stringify(config, null, 2)}\n`).toString("base64"),
      sha,
      branch: "config",
    }),
  });
  return res.ok;
}

async function requeueFailed(source: string, limit: number): Promise<number> {
  if (!process.env.TURSO_DATABASE_URL) return 0;
  const client = createAnimeHubTursoClient();
  const now = Date.now();
  const result = await client.execute({
    sql: `UPDATE jobs
             SET status = 'QUEUED', attempts = 0, next_run_at = ?, last_error = NULL,
                 lease_owner = NULL, lease_until = NULL, updated_at = ?
           WHERE id IN (
             SELECT id FROM jobs
              WHERE source_key = ? AND status = 'FAILED'
              ORDER BY updated_at ASC
              LIMIT ?
           )`,
    args: [now, now, source, limit],
  });
  return Number(result.rowsAffected ?? 0);
}

async function main(): Promise<void> {
  const file = await readConfig();
  const config: Json = file ? { ...file.config } : {};
  const allowlist = String(config.sourceAllowlist ?? Object.keys(DEFAULT_BASE_URLS).join(","))
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);

  const envUrls: Record<string, string> = {
    kuramanime: process.env.KURAMANIME_BASE_URL ?? "",
    kuronime: process.env.KURONIME_BASE_URL ?? "",
    otakudesu: process.env.OTAKUDESU_BASE_URL ?? "",
    oploverz: process.env.OPLOVERZ_SITE_URL ?? "",
    samehadaku: process.env.SAMEHADAKU_BASE_URL ?? "",
  };
  const baseUrls: Record<string, string> = { ...DEFAULT_BASE_URLS };
  for (const [source, value] of Object.entries(envUrls)) {
    if (value.trim()) baseUrls[source] = value.trim().replace(/\/+$/, "");
  }
  Object.assign(baseUrls, config.sourceBaseUrls ?? {});
  const candidates: Record<string, string[]> = config.sourceBaseUrlCandidates ?? {};

  const probes: Probe[] = [];
  const updates: Record<string, { from: string; to: string; why: string }> = {};
  const healthy: string[] = [];

  for (const source of allowlist) {
    const url = baseUrls[source];
    if (!url) continue;
    let result = await probe(source, url);

    if (result.ok && result.finalUrl && hostOf(result.finalUrl) !== hostOf(url)) {
      // Domain lama redirect ke domain baru — ikuti.
      const next = `https://${hostOf(result.finalUrl)}`;
      updates[source] = { from: url, to: next, why: "redirect domain" };
      baseUrls[source] = next;
      healthy.push(source);
    } else if (result.ok) {
      healthy.push(source);
    } else {
      // Coba kandidat domain dari config.
      for (const candidate of candidates[source] ?? []) {
        const alt = await probe(source, candidate);
        if (alt.ok) {
          const next = alt.finalUrl ? `https://${hostOf(alt.finalUrl)}` : candidate;
          updates[source] = { from: url, to: next, why: `domain lama: ${result.reason}` };
          baseUrls[source] = next;
          result = alt;
          healthy.push(source);
          break;
        }
      }
    }
    probes.push(result);
  }

  let configWritten = false;
  if (Object.keys(updates).length > 0 && file && !DRY_RUN) {
    const nextConfig: Json = { ...config, sourceBaseUrls: baseUrls };
    configWritten = await writeConfig(
      nextConfig,
      file.sha,
      `chore(config): auto repair domain sumber (${Object.entries(updates)
        .map(([source, change]) => `${source} â†’ ${hostOf(change.to)}`)
        .join(", ")})`,
    );
  }

  const requeued: Record<string, number> = {};
  for (const source of healthy) {
    if (DRY_RUN) continue;
    const count = await requeueFailed(source, LIMIT);
    if (count > 0) requeued[source] = count;
  }

  const report = {
    at: new Date().toISOString(),
    dryRun: DRY_RUN,
    probes,
    updates,
    configWritten,
    requeued,
  };

  await mkdir(".health", { recursive: true });
  await writeFile(".health/source-repair.json", JSON.stringify(report, null, 2));

  const lines = [
    `## Auto Repair Sumber — ${probes.filter((p) => p.ok).length}/${probes.length} sehat`,
    "",
    ...probes.map((p) =>
      `- **${p.source}**: ${p.ok ? "OK" : "GAGAL"} (${p.reason}) — ${p.finalUrl ?? p.url}`,
    ),
    "",
    Object.keys(updates).length
      ? `Domain diperbarui: ${Object.entries(updates)
          .map(([source, change]) => `${source} ${hostOf(change.from)} â†’ ${hostOf(change.to)}`)
          .join(", ")}`
      : "Tidak ada domain yang perlu diganti.",
    Object.keys(requeued).length
      ? `Job diantrekan ulang: ${Object.entries(requeued)
          .map(([source, count]) => `${source} ${count}`)
          .join(", ")}`
      : "Tidak ada job yang diantrekan ulang.",
  ];
  const markdown = lines.join("\n");
  await writeFile(".health/source-repair-summary.md", markdown);
  if (process.env.GITHUB_STEP_SUMMARY) {
    await appendFile(process.env.GITHUB_STEP_SUMMARY, `${markdown}\n`);
  }
  console.log(JSON.stringify(report, null, 2));
}

await main();

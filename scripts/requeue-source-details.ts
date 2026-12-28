import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { ConvexHttpClient } from "convex/browser";
import { anyApi } from "convex/server";

const execFileAsync = promisify(execFile);
const convexUrl = process.env.CONVEX_URL ?? "https://dusty-cobra-153.convex.cloud";
const token = process.env.COLLECTOR_TOKEN;
if (!token) throw new Error("COLLECTOR_TOKEN wajib diisi");

const client = new ConvexHttpClient(convexUrl);
const api = anyApi;
const requested = (process.env.REPARSE_SOURCE ?? "kuramanime,samehadaku")
  .split(",")
  .map((value) => value.trim().toLowerCase())
  .filter(Boolean);
const userAgent =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";

type Item = { sourceAnimeKey: string; sourceUrl: string; title: string };

function titleFromSlug(slug: string): string {
  return decodeURIComponent(slug).replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim();
}

async function fetchText(url: string): Promise<string> {
  const response = await fetch(url, {
    headers: { "user-agent": userAgent },
    signal: AbortSignal.timeout(90_000),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${url}`);
  return response.text();
}

async function fetchKuramanimePage(page: number): Promise<string> {
  const base = process.env.KURAMANIME_IMPORT_BASE_URL ?? "https://v21.kuramanime.bet";
  const args = ["-sSL", "--max-time", "60", "-A", userAgent];
  const resolveIp = process.env.KURAMANIME_RESOLVE_IP;
  if (resolveIp) args.push("--resolve", `${new URL(base).hostname}:443:${resolveIp}`);
  args.push(`${base}/anime?page=${page}`);
  const { stdout } = await execFileAsync("curl", args, { maxBuffer: 20 * 1024 * 1024 });
  return stdout;
}

async function kuramanime(): Promise<Item[]> {
  const base = process.env.KURAMANIME_IMPORT_BASE_URL ?? "https://v21.kuramanime.bet";
  const maxPages = Number(process.env.KURAMANIME_MAX_PAGE ?? "250");
  const first = await fetchKuramanimePage(1);
  let totalPages = 1;
  for (const match of first.matchAll(/[?&]page=(\d+)/g)) totalPages = Math.max(totalPages, Number(match[1]));
  totalPages = Math.min(totalPages, maxPages);

  const items = new Map<string, Item>();
  for (let page = 1; page <= totalPages; page += 1) {
    const html = page === 1 ? first : await fetchKuramanimePage(page);
    for (const match of html.matchAll(/\/anime\/(\d+)\/([^/?#"'\s]+)/g)) {
      const key = `${match[1]}/${match[2]}`;
      if (!items.has(key)) {
        items.set(key, {
          sourceAnimeKey: key,
          sourceUrl: `${base}/anime/${key}`,
          title: titleFromSlug(match[2]),
        });
      }
    }
    if (page % 25 === 0 || page === totalPages) {
      console.log(`Kuramanime page ${page}/${totalPages}: ${items.size} titles`);
    }
  }
  return [...items.values()];
}

async function oploverz(): Promise<Item[]> {
  const base = process.env.OPLOVERZ_API_URL ?? "https://backapi.oploverz.ac";
  const pageSize = 100;
  const items = new Map<string, Item>();
  let page = 1;
  let lastPage = 1;
  do {
    const response = await fetch(`${base}/api/series?page=${page}&pageSize=${pageSize}`, {
      headers: { "user-agent": userAgent, accept: "application/json" },
      signal: AbortSignal.timeout(90_000),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}: Oploverz API page ${page}`);
    const payload = (await response.json()) as {
      data?: Array<{ slug?: string; title?: string }>;
      meta?: { lastPage?: number };
    };
    for (const series of payload.data ?? []) {
      if (!series.slug) continue;
      items.set(series.slug, {
        sourceAnimeKey: series.slug,
        sourceUrl: `https://oploverz.xin/series/${series.slug}`,
        title: series.title ?? series.slug,
      });
    }
    lastPage = Math.min(Number(payload.meta?.lastPage ?? page), 500);
    console.log(`Oploverz page ${page}/${lastPage}: ${items.size} titles`);
    page += 1;
  } while (page <= lastPage);
  return [...items.values()];
}

async function samehadaku(): Promise<Item[]> {
  const xml = await fetchText("https://samehadaku.li/anime-sitemap.xml");
  const items = new Map<string, Item>();
  for (const match of xml.matchAll(/<loc>\s*([^<]+?)\s*<\/loc>/gi)) {
    const url = match[1].trim();
    const slug = new URL(url).pathname.match(/\/anime\/([^/?#]+)/i)?.[1];
    if (!slug || items.has(slug)) continue;
    items.set(slug, {
      sourceAnimeKey: slug,
      sourceUrl: url,
      title: titleFromSlug(slug),
    });
  }
  return [...items.values()];
}

async function enqueue(sourceKey: string, items: Item[]) {
  let queued = 0;
  const batchSize = 10;
  for (let index = 0; index < items.length; index += batchSize) {
    await Promise.all(
      items.slice(index, index + batchSize).map(async (item) => {
        for (let attempt = 1; attempt <= 5; attempt += 1) {
          try {
            await client.mutation(api.collector.enqueueJob, {
              token,
              sourceKey,
              type: "detail",
              dedupeKey: `reparse:detail:${sourceKey}:${item.sourceAnimeKey}`,
              payload: {
                sourceAnimeKey: item.sourceAnimeKey,
                fallbackStatus: "ONGOING",
              },
              nextRunAt: Date.now(),
            });
            queued += 1;
            return;
          } catch (error) {
            if (attempt === 5) throw error;
            await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** (attempt - 1)));
          }
        }
      })
    );
    if ((index + batchSize) % 100 === 0 || queued === items.length) {
      console.log(`${sourceKey}: queued ${queued}/${items.length}`);
    }
  }
}

for (const sourceKey of requested) {
  if (sourceKey === "kuramanime") {
    const items = await kuramanime();
    await enqueue(sourceKey, items);
  } else if (sourceKey === "samehadaku") {
    const items = await samehadaku();
    await enqueue(sourceKey, items);
  } else if (sourceKey === "oploverz") {
    const items = await oploverz();
    await enqueue(sourceKey, items);
  } else {
    throw new Error(`Sumber reparse tidak didukung: ${sourceKey}`);
  }
}

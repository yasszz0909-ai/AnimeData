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
const baseUrl = process.env.KURAMANIME_IMPORT_BASE_URL ?? "https://v21.kuramanime.bet";
const resolveIp = process.env.KURAMANIME_RESOLVE_IP;
const maxPages = Number(process.env.KURAMANIME_MAX_PAGE ?? "250");
const userAgent =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";

type Item = {
  sourceAnimeKey: string;
  sourceUrl: string;
  title: string;
  sourceStatus: "ONGOING";
};

function titleFromSlug(slug: string): string {
  return decodeURIComponent(slug)
    .replace(/[-_]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

async function fetchPage(page: number): Promise<string> {
  const args = [
    "-sSL",
    "--max-time",
    "60",
    "-A",
    userAgent,
  ];
  if (resolveIp) {
    const host = new URL(baseUrl).hostname;
    args.push("--resolve", `${host}:443:${resolveIp}`);
  }
  args.push(`${baseUrl}/anime?page=${page}`);
  const { stdout } = await execFileAsync("curl", args, {
    maxBuffer: 20 * 1024 * 1024,
  });
  return stdout;
}

function parseItems(html: string): Item[] {
  const seen = new Set<string>();
  const items: Item[] = [];
  for (const match of html.matchAll(/\/anime\/(\d+)\/([^/?#"'\s]+)/g)) {
    const id = match[1];
    const slug = match[2];
    const key = `${id}/${slug}`;
    if (seen.has(key)) continue;
    seen.add(key);
    items.push({
      sourceAnimeKey: key,
      sourceUrl: `${baseUrl}/anime/${key}`,
      title: titleFromSlug(slug),
      sourceStatus: "ONGOING",
    });
  }
  return items;
}

function getMaxPage(html: string): number {
  let max = 1;
  for (const match of html.matchAll(/[?&]page=(\d+)/g)) {
    max = Math.max(max, Number(match[1]));
  }
  return Math.min(max, maxPages);
}

async function main() {
  const firstHtml = await fetchPage(1);
  const totalPages = getMaxPage(firstHtml);
  console.log(`Kuramanime: ${totalPages} halaman`);

  const unique = new Map<string, Item>();
  let pagesFetched = 0;
  for (let page = 1; page <= totalPages; page += 1) {
    const html = page === 1 ? firstHtml : await fetchPage(page);
    for (const item of parseItems(html)) {
      unique.set(item.sourceAnimeKey, item);
    }
    pagesFetched += 1;
    if (page % 20 === 0 || page === totalPages) {
      console.log(`Kuramanime: ${page}/${totalPages} halaman, ${unique.size} judul`);
    }
    if (page > 1) await new Promise((resolve) => setTimeout(resolve, 250));
  }

  const items = [...unique.values()];
  let createdAnime = 0;
  let createdSources = 0;
  let createdDetails = 0;
  for (let index = 0; index < items.length; index += 100) {
    const chunk = items.slice(index, index + 100);
    const result = await client.mutation(api.ingest.enqueueSitemapAnime, {
      token,
      sourceKey: "kuramanime",
      items: chunk,
    });
    createdAnime += Number(result.createdAnime);
    createdSources += Number(result.createdSources);
    createdDetails += Number(result.createdDetails);
  }

  console.log({
    pagesFetched,
    discovered: items.length,
    createdAnime,
    createdSources,
    createdDetails,
  });
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

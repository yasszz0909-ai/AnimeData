import { ConvexHttpClient } from "convex/browser";
import { anyApi } from "convex/server";

const convexUrl = process.env.CONVEX_URL ?? "https://dusty-cobra-153.convex.cloud";
const token = process.env.COLLECTOR_TOKEN;
if (!token) throw new Error("COLLECTOR_TOKEN wajib diisi");

const client = new ConvexHttpClient(convexUrl);
const api = anyApi;

const SOURCES = [
  {
    sourceKey: "oploverz",
    sitemapUrls: ["https://oploverz.xin/sitemap.xml"],
    pathPattern: /\/series\/([^/?#]+)/i,
  },
  {
    sourceKey: "samehadaku",
    sitemapUrls: ["https://samehadaku.li/anime-sitemap.xml"],
    pathPattern: /\/anime\/([^/?#]+)/i,
  },
  {
    sourceKey: "otakudesu",
    sitemapUrls: [
      "https://otakudesu.host/anime-sitemap1.xml",
      "https://otakudesu.host/anime-sitemap2.xml",
    ],
    pathPattern: /\/anime\/([^/?#]+)/i,
  },
  {
    sourceKey: "kuronime",
    sitemapUrls: ["https://kuronime.sbs/sitemap-anime-1.xml"],
    pathPattern: /\/anime\/([^/?#]+)/i,
  },
] as const;

type SitemapItem = {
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

async function fetchText(url: string): Promise<string> {
  const response = await fetch(url, {
    headers: {
      "user-agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36",
    },
    signal: AbortSignal.timeout(90_000),
  });
  if (!response.ok) {
    throw new Error(`Sitemap ${url} gagal: HTTP ${response.status}`);
  }
  return response.text();
}

function parseSitemap(xml: string, pattern: RegExp, seen: Set<string>): SitemapItem[] {
  const output: SitemapItem[] = [];
  for (const match of xml.matchAll(/<loc>\s*([^<]+?)\s*<\/loc>/gi)) {
    const rawUrl = match[1].trim();
    const path = new URL(rawUrl).pathname;
    const slug = path.match(pattern)?.[1];
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);
    output.push({
      sourceAnimeKey: slug,
      sourceUrl: rawUrl,
      title: titleFromSlug(slug),
      sourceStatus: "ONGOING",
    });
  }
  return output;
}

async function main() {
  const limit = Number(process.env.SITEMAP_IMPORT_LIMIT ?? "25000");
  let processed = 0;
  let createdAnime = 0;
  let createdSources = 0;
  let createdDetails = 0;

  for (const source of SOURCES) {
    const seen = new Set<string>();
    const allItems: SitemapItem[] = [];
    for (const sitemapUrl of source.sitemapUrls) {
      const xml = await fetchText(sitemapUrl);
      allItems.push(...parseSitemap(xml, source.pathPattern, seen));
    }
    const items = allItems.slice(0, limit);
    console.log(`${source.sourceKey}: ${items.length} judul dari sitemap`);

    for (let index = 0; index < items.length; index += 100) {
      const chunk = items.slice(index, index + 100);
      const result = await client.mutation(api.ingest.enqueueSitemapAnime, {
        token,
        sourceKey: source.sourceKey,
        items: chunk,
      });
      processed += Number(result.processed);
      createdAnime += Number(result.createdAnime);
      createdSources += Number(result.createdSources);
      createdDetails += Number(result.createdDetails);
      if (index % 5000 === 0) {
        console.log(
          `${source.sourceKey}: ${Math.min(index + chunk.length, items.length)}/${items.length}`
        );
      }
    }
  }

  console.log({ processed, createdAnime, createdSources, createdDetails });
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

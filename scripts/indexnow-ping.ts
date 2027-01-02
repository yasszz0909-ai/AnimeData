/**
 * Kirim URL katalog terbaru ke IndexNow (Bing, Yandex, Seznam, Naver).
 * URL diambil dari sitemap produksi, dibatasi 10.000 per permintaan.
 *
 * Env: SITE_URL (default https://yas-hub-two.vercel.app), INDEXNOW_KEY.
 */

const site = (process.env.SITE_URL ?? "https://yas-hub-two.vercel.app").replace(/\/+$/, "");
const key = process.env.INDEXNOW_KEY ?? "126e3e64efdef789c25fc1fd1fc1115c";
const host = new URL(site).host;
const maxUrls = Math.max(1, Math.min(10000, Number(process.env.INDEXNOW_MAX ?? 5000)));

async function main(): Promise<void> {
  const sitemapResponse = await fetch(`${site}/sitemap.xml`, {
    headers: { "User-Agent": "AnimeData-IndexNow/1.0" },
  });
  if (!sitemapResponse.ok) throw new Error(`sitemap HTTP ${sitemapResponse.status}`);
  const xml = await sitemapResponse.text();

  const urls = Array.from(xml.matchAll(/<loc>([^<]+)<\/loc>/g))
    .map((match) => match[1]?.trim() ?? "")
    .filter((url) => url.startsWith(site))
    .filter((url) => /\/watch\/[^/]+$/.test(url) || /\/studio\/[^/]+$/.test(url))
    .slice(0, maxUrls);

  if (!urls.length) {
    console.log(JSON.stringify({ ok: false, reason: "tidak ada URL watch/studio di sitemap" }));
    return;
  }

  const response = await fetch("https://api.indexnow.org/indexnow", {
    method: "POST",
    headers: { "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify({
      host,
      key,
      keyLocation: `${site}/${key}.txt`,
      urlList: urls,
    }),
  });

  console.log(
    JSON.stringify({
      ok: response.ok,
      status: response.status,
      submitted: urls.length,
      host,
      sample: urls.slice(0, 3),
    }),
  );
  if (!response.ok) {
    console.error(await response.text());
    process.exitCode = 1;
  }
}

await main();

export {};

import * as cheerio from "cheerio";

const url = process.argv[2];
if (!url) throw new Error("Pemakaian: npx tsx scripts/diag-embeds.ts <episodeUrl>");

const res = await fetch(url, {
  headers: {
    "user-agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36",
    accept: "text/html,application/xhtml+xml",
    referer: "https://samehadaku.li/",
  },
});
const html = await res.text();
console.log(`status=${res.status} bytes=${html.length}`);

const $ = cheerio.load(html);

const options: string[] = [];
$("select.mirror option, select[name='server'] option, select#mirror option").each((_, el) => {
  const v = $(el).attr("value") ?? "";
  const label = $(el).text().trim();
  if (v) options.push(`${label} => ${v.slice(0, 120)}`);
});
console.log(`opsi mirror: ${options.length}`);
options.slice(0, 10).forEach((o) => console.log("  ", o));

const iframes: string[] = [];
$("iframe").each((_, el) => {
  const src = $(el).attr("src");
  if (src) iframes.push(src);
});
console.log(`iframe: ${iframes.length}`);
iframes.slice(0, 10).forEach((s) => {
  try {
    console.log("   host:", new URL(s).host);
  } catch {
    console.log("   (invalid)", s.slice(0, 60));
  }
});

// Look for any script that mentions iframe/source
const scripts = $("script")
  .map((_, el) => $(el).html() ?? "")
  .get()
  .filter((s) => /iframe|mirror|player|iframe/i.test(s));
console.log(`skrip relevan: ${scripts.length}`);
scripts.slice(0, 3).forEach((s) => console.log("   ", s.replace(/\s+/g, " ").slice(0, 200)));

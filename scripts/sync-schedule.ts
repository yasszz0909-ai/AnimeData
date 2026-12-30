/**
 * Sinkronisasi jadwal rilis mingguan (hari tayang) dari situs sumber.
 *
 * Sumber:
 *   - otakudesu.host/jadwal-rilis/   (h2 hari + daftar tautan anime)
 *   - kuronime.sbs/jadwal-rilis/     (section per hari + kartu anime)
 *
 * Hasil disimpan ke kolom `anime.airing_day` (0=Senin .. 6=Minggu, WIB).
 * Pencocokan: page_url di `anime_sources`, lalu fallback normalisasi judul.
 *
 * Usage:
 *   npx tsx scripts/sync-schedule.ts            # tulis ke Turso
 *   npx tsx scripts/sync-schedule.ts --dry      # hanya laporan
 *   npx tsx scripts/sync-schedule.ts --dump     # tampilkan cuplikan page_url DB
 *
 * Env: TURSO_DATABASE_URL, TURSO_AUTH_TOKEN
 */
import { createAnimeHubTursoClient } from "../src/lib/animehub/turso/client";
import { ensureTursoSchema } from "../src/lib/animehub/turso/schema";

const DAY_NAMES = ["Senin", "Selasa", "Rabu", "Kamis", "Jumat", "Sabtu", "Minggu"];
const DAY_INDEX = new Map(DAY_NAMES.map((name, index) => [name.toLowerCase(), index]));

const DRY = process.argv.includes("--dry");
const DUMP = process.argv.includes("--dump");

const SOURCES = [
  { name: "otakudesu", url: "https://otakudesu.host/jadwal-rilis/" },
  { name: "kuronime", url: "https://kuronime.sbs/jadwal-rilis/" },
];

interface Entry {
  day: number;
  title: string;
  url: string;
}

function decodeEntities(input: string): string {
  return input
    .replace(/&#0?39;|&apos;|&#8217;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#(x[0-9a-f]+|\d+);/gi, (match, code: string) => {
      const value = code[0] === "x" || code[0] === "X" ? Number.parseInt(code.slice(1), 16) : Number.parseInt(code, 10);
      return Number.isFinite(value) ? String.fromCodePoint(value) : match;
    })
    .replace(/\s+/g, " ")
    .trim();
}

function stripTags(input: string): string {
  return decodeEntities(input.replace(/<[^>]*>/g, " "));
}

function urlKey(value: string): string {
  try {
    const url = new URL(value, "https://example.invalid");
    const host = url.hostname.toLowerCase().replace(/^www\./, "");
    const path = url.pathname.toLowerCase().replace(/\/+$/, "");
    return `${host}${path}`;
  } catch {
    return value.toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/+$/, "");
  }
}

function titleKey(value: string): string {
  return value
    .toLowerCase()
    .replace(/\bsub\s*indo\b/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

async function fetchHtml(url: string): Promise<string> {
  const response = await fetch(url, {
    headers: {
      "user-agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36",
      accept: "text/html,application/xhtml+xml",
      "accept-language": "id-ID,id;q=0.9,en;q=0.8",
    },
    signal: AbortSignal.timeout(45_000),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status} ${url}`);
  return response.text();
}

function parseAnchors(section: string, base: string, day: number, out: Entry[]): void {
  const anchorRe = /<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  let match: RegExpExecArray | null;
  while ((match = anchorRe.exec(section))) {
    const href = match[1];
    if (!/\/anime\//i.test(href)) continue;
    const title = stripTags(match[2]) || decodeEntities(/aria-label="([^"]*)"/i.exec(match[0])?.[1] ?? "");
    if (!title) continue;
    let absolute: string;
    try {
      absolute = new URL(href, base).toString();
    } catch {
      continue;
    }
    out.push({ day, title, url: absolute });
  }
}

function parseOtakudesu(html: string): Entry[] {
  const out: Entry[] = [];
  const headingRe = /<h[1-6][^>]*>\s*(Senin|Selasa|Rabu|Kamis|Jumat|Sabtu|Minggu)\s*<\/h[1-6]>/gi;
  const headings: { day: number; start: number; end: number }[] = [];
  let match: RegExpExecArray | null;
  while ((match = headingRe.exec(html))) {
    const day = DAY_INDEX.get(match[1].toLowerCase());
    if (day === undefined) continue;
    headings.push({ day, start: match.index, end: match.index + match[0].length });
  }
  for (let index = 0; index < headings.length; index += 1) {
    const current = headings[index];
    const next = headings[index + 1];
    const section = html.slice(current.end, next ? next.start : html.length);
    parseAnchors(section, "https://otakudesu.host/", current.day, out);
  }
  return out;
}

function parseKuronime(html: string): Entry[] {
  const out: Entry[] = [];
  // Section per hari: <section ... aria-labelledby="schedule-Monday"> ... <h2 id="schedule-Monday">Senin</h2>
  const sectionRe = /<section\b[^>]*aria-labelledby="schedule-[A-Za-z]+"[\s\S]*?<\/section>/gi;
  const idToDay = new Map([
    ["monday", 0],
    ["tuesday", 1],
    ["wednesday", 2],
    ["thursday", 3],
    ["friday", 4],
    ["saturday", 5],
    ["sunday", 6],
  ]);
  let match: RegExpExecArray | null;
  while ((match = sectionRe.exec(html))) {
    const section = match[0];
    const id = /aria-labelledby="schedule-([A-Za-z]+)"/i.exec(section)?.[1]?.toLowerCase();
    const day = id ? idToDay.get(id) : undefined;
    if (day === undefined) continue;
    parseAnchors(section, "https://kuronime.sbs/", day, out);
  }
  return out;
}

async function main(): Promise<void> {
  const client = createAnimeHubTursoClient();
  await ensureTursoSchema(client);

  if (DUMP) {
    const sample = await client.execute("SELECT page_url FROM anime_sources LIMIT 5");
    console.log("contoh page_url:", sample.rows.map((row) => String(row.page_url)));
  }

  const entries: Entry[] = [];
  const sourceReport: Record<string, { entries: number; error?: string }> = {};
  for (const source of SOURCES) {
    try {
      const html = await fetchHtml(source.url);
      const parsed = source.name === "otakudesu" ? parseOtakudesu(html) : parseKuronime(html);
      entries.push(...parsed);
      sourceReport[source.name] = { entries: parsed.length };
    } catch (error) {
      sourceReport[source.name] = { entries: 0, error: String(error) };
    }
  }
  console.log("sumber:", JSON.stringify(sourceReport));

  // Map page_url & judul -> anime_id
  const sources = await client.execute(
    "SELECT anime_id, page_url FROM anime_sources",
  );
  const byUrl = new Map<string, string>();
  for (const row of sources.rows) {
    const url = row.page_url ? urlKey(String(row.page_url)) : "";
    if (url) byUrl.set(url, String(row.anime_id));
  }

  const animeRows = await client.execute(
    "SELECT id, title, title_alt, airing_day FROM anime",
  );
  const byTitle = new Map<string, string>();
  const currentDay = new Map<string, number | null>();
  for (const row of animeRows.rows) {
    const id = String(row.id);
    currentDay.set(id, row.airing_day === null || row.airing_day === undefined ? null : Number(row.airing_day));
    for (const raw of [row.title, row.title_alt]) {
      const key = raw ? titleKey(String(raw)) : "";
      if (key && !byTitle.has(key)) byTitle.set(key, id);
    }
  }

  const matched = new Map<string, { day: number; via: string; title: string; url: string }>();
  let unmatched = 0;
  for (const entry of entries) {
    const id = byUrl.get(urlKey(entry.url)) ?? byTitle.get(titleKey(entry.title));
    if (!id) {
      unmatched += 1;
      continue;
    }
    const existing = matched.get(id);
    if (!existing) matched.set(id, { day: entry.day, via: "url", title: entry.title, url: entry.url });
    void existing;
  }

  const updates: { id: string; day: number }[] = [];
  for (const [id, info] of matched) {
    if (currentDay.get(id) !== info.day) updates.push({ id, day: info.day });
  }

  console.log(`entri jadwal: ${entries.length}, cocok: ${matched.size}, tidak cocok: ${unmatched}, perlu update: ${updates.length}`);
  const perDay = new Map<number, number>();
  for (const info of matched.values()) perDay.set(info.day, (perDay.get(info.day) ?? 0) + 1);
  console.log(
    "per hari:",
    DAY_NAMES.map((name, index) => `${name}=${perDay.get(index) ?? 0}`).join(" "),
  );

  if (DRY) {
    console.log("(dry-run, tidak ada perubahan ditulis)");
    client.close();
    return;
  }

  for (const update of updates) {
    await client.execute({
      sql: "UPDATE anime SET airing_day = ? WHERE id = ?",
      args: [update.day, update.id],
    });
  }
  console.log(`selesai: ${updates.length} baris diperbarui`);
  client.close();
}

void main().catch((error) => {
  console.error(error);
  process.exit(1);
});

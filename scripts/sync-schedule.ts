/**
 * Sinkronisasi jadwal rilis mingguan (hari & jam tayang, WIB) dari AniList.
 *
 * Alasan: situs sumber (otakudesu/kuronime) memblokir IP GitHub Actions (403),
 * sedangkan AniList GraphQL terbuka dan memuat jadwal episode per judul.
 *
 * Alur:
 *   1. Ambil airingSchedules 8 hari ke depan, cocokkan judulnya ke kandidat.
 *   2. Sisa kandidat dicari satu per satu lewat Media(search:) + nextAiringEpisode.
 *   3. Simpan `anime.airing_day` (0=Senin .. 6=Minggu) dan `anime.airing_time` ("HH:MM").
 *
 * Kandidat = anime publik (PLAYABLE/COMING_SOON) yang source_status-nya ONGOING.
 *
 * Usage:
 *   npx tsx scripts/sync-schedule.ts                     # tulis ke Turso
 *   npx tsx scripts/sync-schedule.ts --dry               # hanya laporan
 *   npx tsx scripts/sync-schedule.ts --dry --snapshot    # tanpa DB (pakai snapshot publik)
 *   npx tsx scripts/sync-schedule.ts --dry --limit 10    # batasi pencarian per judul
 *
 * Env: TURSO_DATABASE_URL, TURSO_AUTH_TOKEN (tidak perlu untuk --dry --snapshot)
 */
import { createAnimeHubTursoClient } from "../src/lib/animehub/turso/client";
import { ensureTursoSchema } from "../src/lib/animehub/turso/schema";

const DAY_NAMES = ["Senin", "Selasa", "Rabu", "Kamis", "Jumat", "Sabtu", "Minggu"];

const DRY = process.argv.includes("--dry");
const OFFLINE = process.argv.includes("--snapshot");
const LIMIT_ARG = (() => {
  const index = process.argv.indexOf("--limit");
  const parsed = index >= 0 ? Number(process.argv[index + 1]) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
})();

const ANILIST_URL = "https://graphql.anilist.co";
const PAGE_SIZE = 50;
const MAX_PAGES = 120;
const WINDOW_SECONDS = 8 * 24 * 3600;
const WIB_OFFSET_SECONDS = 7 * 3600;
const SEARCH_DELAY_MS = 900;

interface AnimeRow {
  id: string;
  titles: string[];
  year: number | null;
  airingDay: number | null;
  airingTime: string | null;
}

interface ScheduleEntry {
  day: number;
  time: string;
  titles: string[];
}

function titleKey(value: string): string {
  return value
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\bsub\s*indo\b/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function wibParts(epochSeconds: number): { day: number; time: string } {
  const date = new Date((epochSeconds + WIB_OFFSET_SECONDS) * 1000);
  const weekday = date.getUTCDay(); // 0=Minggu .. 6=Sabtu
  const day = (weekday + 6) % 7; // 0=Senin .. 6=Minggu
  const time = `${String(date.getUTCHours()).padStart(2, "0")}:${String(date.getUTCMinutes()).padStart(2, "0")}`;
  return { day, time };
}

async function anilist<T>(query: string, variables: Record<string, unknown>): Promise<T> {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const response = await fetch(ANILIST_URL, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(45_000),
    });
    if (response.status === 429) {
      const wait = Number(response.headers.get("retry-after") ?? 20);
      await new Promise((resolve) => setTimeout(resolve, Math.max(5, wait) * 1000));
      continue;
    }
    if (!response.ok) throw new Error(`AniList HTTP ${response.status}`);
    const payload = (await response.json()) as { data?: T; errors?: { message: string }[] };
    if (payload.errors?.length) throw new Error(payload.errors.map((item) => item.message).join("; "));
    if (!payload.data) throw new Error("AniList response kosong");
    return payload.data;
  }
  throw new Error("AniList terlalu banyak 429");
}

const SCHEDULE_QUERY = `
query ($page: Int, $from: Int, $to: Int) {
  Page(page: $page, perPage: ${PAGE_SIZE}) {
    pageInfo { hasNextPage }
    airingSchedules(airingAt_greater: $from, airingAt_lesser: $to, sort: TIME) {
      airingAt
      mediaId
      media {
        type
        title { romaji english native }
        synonyms
      }
    }
  }
}`;

async function fetchSchedule(): Promise<ScheduleEntry[]> {
  const now = Math.floor(Date.now() / 1000);
  const entries: ScheduleEntry[] = [];
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const data = await anilist<{
      Page: {
        pageInfo: { hasNextPage: boolean };
        airingSchedules: {
          airingAt: number;
          media: {
            type: string;
            title: { romaji: string | null; english: string | null; native: string | null };
            synonyms: string[] | null;
          } | null;
        }[];
      };
    }>(SCHEDULE_QUERY, { page, from: now, to: now + WINDOW_SECONDS });
    for (const schedule of data.Page.airingSchedules) {
      if (!schedule.media || schedule.media.type !== "ANIME") continue;
      const titles = [
        schedule.media.title.romaji,
        schedule.media.title.english,
        schedule.media.title.native,
        ...(schedule.media.synonyms ?? []),
      ].filter((value): value is string => Boolean(value));
      const { day, time } = wibParts(schedule.airingAt);
      entries.push({ day, time, titles });
    }
    if (!data.Page.pageInfo.hasNextPage) break;
    await new Promise((resolve) => setTimeout(resolve, 700));
  }
  return entries;
}

const SEARCH_QUERY = `
query ($search: String) {
  Media(search: $search, type: ANIME) {
    id
    title { romaji english native }
    startDate { year }
    nextAiringEpisode { airingAt episode }
  }
}`;

async function searchNextAiring(
  title: string,
): Promise<{ airingAt: number; startYear: number | null } | null> {
  try {
    const data = await anilist<{
      Media: {
        startDate: { year: number | null } | null;
        nextAiringEpisode: { airingAt: number } | null;
      } | null;
    }>(SEARCH_QUERY, { search: title });
    const next = data.Media?.nextAiringEpisode;
    if (!next) return null;
    return { airingAt: next.airingAt, startYear: data.Media?.startDate?.year ?? null };
  } catch {
    return null;
  }
}

async function loadFromSnapshot(): Promise<AnimeRow[]> {
  const base = "https://raw.githubusercontent.com/yasszz0909-ai/AnimeData/snapshot";
  const manifest = (await (await fetch(`${base}/manifest.json`)).json()) as {
    catalogFiles: string[];
  };
  const rows: AnimeRow[] = [];
  for (const file of manifest.catalogFiles) {
    const items = (await (await fetch(`${base}/${file}`)).json()) as {
      id: string;
      title: string;
      titleAlt: string | null;
      year: number | null;
      publicationStatus: string;
      sourceStatus: string;
      airingDay?: number | null;
      airingTime?: string | null;
    }[];
    for (const item of items) {
      if (item.publicationStatus === "HIDDEN") continue;
      if (item.sourceStatus !== "ONGOING") continue;
      rows.push({
        id: item.id,
        titles: [item.title, item.titleAlt ?? ""].filter(Boolean),
        year: item.year,
        airingDay: item.airingDay ?? null,
        airingTime: item.airingTime ?? null,
      });
    }
  }
  return rows;
}

async function loadFromDatabase(): Promise<AnimeRow[]> {
  const client = createAnimeHubTursoClient();
  await ensureTursoSchema(client);
  const result = await client.execute(
    `SELECT id, title, title_alt, year, airing_day, airing_time
       FROM anime
      WHERE publication_status IN ('PLAYABLE','COMING_SOON')
        AND source_status = 'ONGOING'`,
  );
  client.close();
  return result.rows.map((row) => ({
    id: String(row.id),
    titles: [row.title ? String(row.title) : "", row.title_alt ? String(row.title_alt) : ""].filter(Boolean),
    year: row.year === null || row.year === undefined ? null : Number(row.year),
    airingDay: row.airing_day === null || row.airing_day === undefined ? null : Number(row.airing_day),
    airingTime: row.airing_time ? String(row.airing_time) : null,
  }));
}

async function main(): Promise<void> {
  const candidates = OFFLINE ? await loadFromSnapshot() : await loadFromDatabase();
  console.log(`kandidat anime tayang: ${candidates.length}`);

  const byTitle = new Map<string, AnimeRow>();
  const byId = new Map<string, AnimeRow>();
  for (const anime of candidates) {
    byId.set(anime.id, anime);
    for (const title of anime.titles) {
      const key = titleKey(title);
      if (key && !byTitle.has(key)) byTitle.set(key, anime);
    }
  }

  const entries = await fetchSchedule();
  console.log(`entri jadwal AniList (8 hari): ${entries.length}`);

  const matched = new Map<string, { day: number; time: string }>();
  for (const entry of entries) {
    for (const title of entry.titles) {
      const key = titleKey(title);
      if (!key) continue;
      const anime = byTitle.get(key);
      if (anime && !matched.has(anime.id)) {
        matched.set(anime.id, { day: entry.day, time: entry.time });
        break;
      }
    }
  }
  console.log(`cocok dari sweep: ${matched.size}`);

  const searchTargets = candidates.filter((anime) => !matched.has(anime.id));
  const maxSearches = LIMIT_ARG ?? searchTargets.length;
  let searched = 0;
  for (const anime of searchTargets.slice(0, maxSearches)) {
    const title = anime.titles[0];
    if (!title) continue;
    searched += 1;
    const next = await searchNextAiring(title);
    if (next) {
      // Hindari salah judul: tahun rilis tidak boleh berbeda jauh.
      if (anime.year && next.startYear && Math.abs(anime.year - next.startYear) > 1) {
        await new Promise((resolve) => setTimeout(resolve, SEARCH_DELAY_MS));
        continue;
      }
      const { day, time } = wibParts(next.airingAt);
      matched.set(anime.id, { day, time });
    }
    await new Promise((resolve) => setTimeout(resolve, SEARCH_DELAY_MS));
  }
  console.log(`pencarian per judul: ${searched}, total cocok: ${matched.size}`);

  const updates: { id: string; day: number; time: string }[] = [];
  for (const [id, info] of matched) {
    const anime = byId.get(id);
    if (!anime || anime.airingDay !== info.day || anime.airingTime !== info.time) {
      updates.push({ id, day: info.day, time: info.time });
    }
  }

  console.log(`perlu update: ${updates.length}`);
  const perDay = new Map<number, number>();
  for (const info of matched.values()) perDay.set(info.day, (perDay.get(info.day) ?? 0) + 1);
  console.log("per hari:", DAY_NAMES.map((name, index) => `${name}=${perDay.get(index) ?? 0}`).join(" "));
  for (const [id, info] of Array.from(matched.entries()).slice(0, 5)) {
    console.log(`  contoh: ${byId.get(id)?.titles[0] ?? id} -> ${DAY_NAMES[info.day]} ${info.time}`);
  }

  if (DRY || OFFLINE) {
    console.log("(dry-run, tidak ada perubahan ditulis)");
    return;
  }

  const client = createAnimeHubTursoClient();
  await ensureTursoSchema(client);
  for (const update of updates) {
    await client.execute({
      sql: "UPDATE anime SET airing_day = ?, airing_time = ? WHERE id = ?",
      args: [update.day, update.time, update.id],
    });
  }
  client.close();
  console.log(`selesai: ${updates.length} baris diperbarui`);
}

void main().catch((error) => {
  console.error(error);
  process.exit(1);
});

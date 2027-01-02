/**
 * Sinkronisasi jadwal rilis mingguan (hari & jam tayang, WIB) dari AniList.
 *
 * Alasan: situs sumber (otakudesu/kuronime) memblokir IP GitHub Actions (403),
 * sedangkan AniList GraphQL terbuka dan memuat jadwal episode per judul.
 *
 * Alur:
 *   1. Ambil airingSchedules 8 hari ke depan, cocokkan judulnya ke kandidat.
 *      Pencocokan juga memeriksa tahun rilis supaya judul kembar (remake) tidak
 *      tertukar.
 *   2. Kandidat yang belum cocok dicari per judul lewat Media(search:) dengan
 *      alias (8 judul per satu request, hemat kuota AniList) + nextAiringEpisode.
 *   3. Bila AniList menyatakan judul itu tidak punya episode berikutnya
 *      (selesai/ditunda), jadwal lama dihapus — supaya jadwal tidak basi.
 *   4. Simpan `anime.airing_day` (0=Senin .. 6=Minggu) dan `anime.airing_time` ("HH:MM").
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
import { writeFileSync } from "node:fs";
import { createAnimeHubTursoClient } from "../src/lib/animehub/turso/client";
import { ensureTursoSchema } from "../src/lib/animehub/turso/schema";
import {
  SCHEDULE_DAY_NAMES as DAY_NAMES,
  titleKey,
  wibParts,
} from "../src/lib/animehub/schedule-utils";

const DRY = process.argv.includes("--dry");
const OFFLINE = process.argv.includes("--snapshot");
const LIMIT_ARG = (() => {
  const index = process.argv.indexOf("--limit");
  const parsed = index >= 0 ? Number(process.argv[index + 1]) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
})();
const STALE_HOURS_ARG = (() => {
  const index = process.argv.indexOf("--if-stale");
  const parsed = index >= 0 ? Number(process.argv[index + 1]) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
})();
const OUT_ARG = (() => {
  const index = process.argv.indexOf("--out");
  return index >= 0 ? process.argv[index + 1] ?? null : null;
})();

const ANILIST_URL = "https://graphql.anilist.co";
const PAGE_SIZE = 50;
const MAX_PAGES = 120;
const WINDOW_SECONDS = 8 * 24 * 3600;
const SEARCH_DELAY_MS = 2200;
const BATCH_SIZE = 8;
/** Jumlah batch pencarian judul yang berjalan bersamaan. */
const SEARCH_PARALLEL = 3;

interface AnimeRow {
  id: string;
  titles: string[];
  year: number | null;
  airingDay: number | null;
  airingTime: string | null;
  airingStatus: string | null;
  airingEpisode: number | null;
  airingAt: number | null;
}

interface ScheduleEntry {
  day: number;
  time: string;
  titles: string[];
  year: number | null;
  status: string;
  episode: number | null;
  airingAt: number;
}

interface MediaResult {
  title: { romaji: string | null; english: string | null; native: string | null } | null;
  synonyms: string[] | null;
  startDate: { year: number | null } | null;
  status: string | null;
  nextAiringEpisode: { airingAt: number; episode: number | null } | null;
}

type Resolution =
  | {
      kind: "schedule";
      day: number;
      time: string;
      status: string;
      episode: number | null;
      airingAt: number;
    }
  | { kind: "clear"; status: string }
  | { kind: "unknown" };

async function anilist<T>(query: string, variables: Record<string, unknown>): Promise<T> {
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      const response = await fetch(ANILIST_URL, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ query, variables }),
        signal: AbortSignal.timeout(45_000),
      });
      if (response.status === 429) {
        const wait = Number(response.headers.get("retry-after") ?? 30);
        await new Promise((resolve) => setTimeout(resolve, Math.max(5, wait) * 1000));
        continue;
      }
      if (response.status >= 500) {
        await new Promise((resolve) => setTimeout(resolve, 2000 * (attempt + 1)));
        continue;
      }
      if (!response.ok) throw new Error(`AniList HTTP ${response.status}`);
      const payload = (await response.json()) as { data?: T; errors?: { message: string; status?: number }[] };
      if (payload.errors?.length) {
        // Error pada satu alias tidak boleh menggagalkan seluruh batch.
        if (payload.data) return payload.data;
        throw new Error(payload.errors.map((item) => item.message).join("; "));
      }
      if (!payload.data) throw new Error("AniList response kosong");
      return payload.data;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 1500 * (attempt + 1)));
    }
  }
  throw lastError instanceof Error ? lastError : new Error("AniList gagal");
}

const SCHEDULE_QUERY = `
query ($page: Int, $from: Int, $to: Int) {
  Page(page: $page, perPage: ${PAGE_SIZE}) {
    pageInfo { hasNextPage }
    airingSchedules(airingAt_greater: $from, airingAt_lesser: $to, sort: TIME) {
      airingAt
      episode
      mediaId
      media {
        type
        title { romaji english native }
        synonyms
        startDate { year }
        status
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
          episode: number | null;
          media: {
            type: string;
            title: { romaji: string | null; english: string | null; native: string | null };
            synonyms: string[] | null;
            startDate: { year: number | null } | null;
            status: string | null;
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
      entries.push({
        day,
        time,
        titles,
        year: schedule.media.startDate?.year ?? null,
        status: schedule.media.status ?? "RELEASING",
        episode: schedule.episode ?? null,
        airingAt: schedule.airingAt,
      });
    }
    if (!data.Page.pageInfo.hasNextPage) break;
    await new Promise((resolve) => setTimeout(resolve, 700));
  }
  return entries;
}

function mediaFields(): string {
  return `
    title { romaji english native }
    synonyms
    startDate { year }
    status
    nextAiringEpisode { airingAt episode }
  `;
}

/**
 * Satu request untuk beberapa judul (alias m0..mN).
 *
 * Memakai `Page { media(...) }` — bukan `Media(search:)` — karena `Media` melempar
 * HTTP 404 "Not Found." saat judul tidak ditemukan dan itu menggagalkan satu
 * batch. `Page` mengembalikan daftar kosong dengan aman.
 */
async function searchMediaBatch(titles: string[]): Promise<MediaResult[][]> {
  const variables: Record<string, unknown> = {};
  const aliases = titles.map((title, index) => {
    variables[`q${index}`] = title;
    return `m${index}: Page(page: 1, perPage: 5) { media(search: $q${index}, type: ANIME) {${mediaFields()}} }`;
  });
  const declaration = titles.map((_, index) => `$q${index}: String`).join(", ");
  const query = `query (${declaration}) {\n${aliases.join("\n")}\n}`;
  try {
    const data = await anilist<Record<string, { media?: (MediaResult | null)[] } | null>>(query, variables);
    return titles.map((_, index) => (data[`m${index}`]?.media ?? []).filter((item): item is MediaResult => Boolean(item)));
  } catch (error) {
    console.error(
      `batch pencarian gagal (${titles.length} judul): ${error instanceof Error ? error.message : error}`,
    );
    return titles.map(() => []);
  }
}

/** Pilih hasil AniList yang judul & tahunnya benar-benar cocok. */
function pickMatch(anime: AnimeRow, candidates: MediaResult[]): MediaResult | null {
  const keys = titleKeys(anime);
  for (const media of candidates) {
    if (!keysAreSimilar(keys, mediaTitleKeys(media))) continue;
    const mediaYear = media.startDate?.year ?? null;
    if (anime.year && mediaYear && Math.abs(anime.year - mediaYear) > 1) continue;
    return media;
  }
  return null;
}

function titleKeys(anime: AnimeRow): Set<string> {
  const keys = new Set<string>();
  for (const title of anime.titles) {
    const key = titleKey(title);
    if (key) keys.add(key);
  }
  return keys;
}

function mediaTitleKeys(media: MediaResult): Set<string> {
  const values = [
    media.title?.romaji,
    media.title?.english,
    media.title?.native,
    ...(media.synonyms ?? []),
  ].filter((value): value is string => Boolean(value));
  return new Set(values.map(titleKey).filter(Boolean));
}

// Judul AniList sering menambah imbuhan ("(TV)", "Season 2", "Part 1") yang
// tidak ada di judul sumber. Kata-kata ini dibuang sebelum membandingkan token.
const TITLE_STOPWORDS = new Set([
  "the", "a", "an", "of", "no", "wa", "ga", "to", "in", "on", "and",
  "season", "part", "cour", "tv", "ova", "ona", "movie", "sub", "indo",
]);

function tokensOf(key: string): Set<string> {
  const out = new Set<string>();
  for (const token of key.split(" ")) {
    if (token && !TITLE_STOPWORDS.has(token)) out.add(token);
  }
  return out;
}

/** Kemiripan token (Jaccard): 1 untuk judul identik. */
function titleSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const token of a) if (b.has(token)) shared += 1;
  const union = a.size + b.size - shared;
  return union === 0 ? 0 : shared / union;
}

/** Cocok persis, atau ≥80% token sama (judul hanya beda imbuhan). */
function keysAreSimilar(keys: Set<string>, candidateKeys: Set<string>): boolean {
  for (const a of keys) {
    if (candidateKeys.has(a)) return true;
    const ta = tokensOf(a);
    for (const b of candidateKeys) {
      if (titleSimilarity(ta, tokensOf(b)) >= 0.8) return true;
    }
  }
  return false;
}

/** Cocokkan kandidat dengan satu hasil AniList; tolak bila judul/tahun meragukan. */
function resolve(anime: AnimeRow, media: MediaResult | null): Resolution {
  if (!media) return { kind: "unknown" };

  const keys = titleKeys(anime);
  const candidateKeys = mediaTitleKeys(media);
  // Cocok persis, atau beda imbuhan saja (lihat keysAreSimilar). Bila ragu,
  // jangan sentuh data sama sekali.
  if (!keysAreSimilar(keys, candidateKeys)) return { kind: "unknown" };

  // Tahun rilis AniList tidak boleh berselisih lebih dari 1 tahun dari data kita.
  const mediaYear = media.startDate?.year ?? null;
  if (anime.year && mediaYear && Math.abs(anime.year - mediaYear) > 1) return { kind: "unknown" };

  if (media.nextAiringEpisode?.airingAt) {
    const { day, time } = wibParts(media.nextAiringEpisode.airingAt);
    return {
      kind: "schedule",
      day,
      time,
      status: media.status ?? "RELEASING",
      episode: media.nextAiringEpisode.episode ?? null,
      airingAt: media.nextAiringEpisode.airingAt * 1000,
    };
  }

  // Judul sama, tahun sama, tapi AniList tidak punya episode berikutnya:
  // berarti sudah selesai / ditunda -> jadwal lama dibersihkan.
  return { kind: "clear", status: media.status ?? "FINISHED" };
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
      airingStatus?: string | null;
      airingEpisode?: number | null;
      airingAt?: number | null;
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
        airingStatus: item.airingStatus ?? null,
        airingEpisode: item.airingEpisode ?? null,
        airingAt: item.airingAt ?? null,
      });
    }
  }
  return rows;
}

async function loadFromDatabase(): Promise<AnimeRow[]> {
  const client = createAnimeHubTursoClient();
  await ensureTursoSchema(client);
  const result = await client.execute(
    `SELECT id, title, title_alt, year, airing_day, airing_time, airing_status,
            airing_episode, airing_at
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
    airingStatus: row.airing_status ? String(row.airing_status) : null,
    airingEpisode:
      row.airing_episode === null || row.airing_episode === undefined
        ? null
        : Number(row.airing_episode),
    airingAt: row.airing_at === null || row.airing_at === undefined ? null : Number(row.airing_at),
  }));
}

interface Update {
  id: string;
  day: number | null;
  time: string | null;
  status: string | null;
  episode: number | null;
  airingAt: number | null;
}

async function main(): Promise<void> {
  if (STALE_HOURS_ARG && !OFFLINE && !DRY) {
    const check = createAnimeHubTursoClient();
    await ensureTursoSchema(check);
    const result = await check.execute("SELECT MAX(airing_updated_at) AS latest FROM anime");
    check.close();
    const latest = Number(result.rows[0]?.latest ?? 0);
    const ageHours = latest > 0 ? (Date.now() / 1000 - latest) / 3600 : Infinity;
    if (ageHours < STALE_HOURS_ARG) {
      console.log(`jadwal masih segar (${ageHours.toFixed(1)} jam), lewati sinkronisasi`);
      return;
    }
  }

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
  // Pencocokan longgar untuk sweep: entri AniList yang judulnya hanya beda
  // imbuhan ("Season 2", "(TV)") tetap menemukan anime kandidat.
  const looseList = candidates.map((anime) => ({ anime, keys: [...titleKeys(anime)] }));
  const fuzzyAnimeFor = (key: string): AnimeRow | undefined => {
    const tokens = tokensOf(key);
    for (const item of looseList) {
      for (const candidateKey of item.keys) {
        if (titleSimilarity(tokens, tokensOf(candidateKey)) >= 0.8) return item.anime;
      }
    }
    return undefined;
  };
  console.log(`entri jadwal AniList (8 hari): ${entries.length}`);

  const resolutions = new Map<string, Resolution>();
  for (const entry of entries) {
    const entryYear = entry.year;
    for (const title of entry.titles) {
      const key = titleKey(title);
      if (!key) continue;
      const anime = byTitle.get(key) ?? fuzzyAnimeFor(key);
      if (!anime || resolutions.has(anime.id)) continue;
      // Tolak bila tahun rilis berbeda jauh (judul kembar / remake).
      if (anime.year && entryYear && Math.abs(anime.year - entryYear) > 1) continue;
      resolutions.set(anime.id, {
        kind: "schedule",
        day: entry.day,
        time: entry.time,
        status: entry.status || "RELEASING",
        episode: entry.episode,
        airingAt: entry.airingAt * 1000,
      });
      if ((process.env.DEBUG_IDS ?? "").split(",").includes(anime.id)) {
        console.log("sweep-match", anime.id, "key=", key, "->", entry.titles.join(" | "), entry.status);
      }
      break;
    }
  }
  console.log(`cocok dari sweep: ${resolutions.size}`);

  let searched = 0;

  const searchRound = async (targets: AnimeRow[], titleIndex: number): Promise<void> => {
    const queue = targets.slice(0, titleIndex === 0 ? (LIMIT_ARG ?? targets.length) : targets.length);
    const batches: AnimeRow[][] = [];
    for (let start = 0; start < queue.length; start += BATCH_SIZE) {
      batches.push(queue.slice(start, start + BATCH_SIZE));
    }
    for (const anime of queue) {
      if (!anime.titles[titleIndex]) resolutions.set(anime.id, { kind: "unknown" });
    }
    // Beberapa batch berjalan paralel: pencarian 900 judul butuh ~27 menit bila
    // berurutan sehingga run terpotong timeout. 3 batch sekaligus masih jauh di
    // bawah batas 90 permintaan/menit AniList.
    let cursor = 0;
    let done = 0;
    const lane = async (): Promise<void> => {
      for (;;) {
        const batch = batches[cursor];
        cursor += 1;
        if (!batch) return;
        const searchable = batch.filter((anime) => Boolean(anime.titles[titleIndex]));
        if (searchable.length > 0) {
          const results = await searchMediaBatch(searchable.map((anime) => anime.titles[titleIndex]));
          searchable.forEach((anime, index) => {
            searched += 1;
            resolutions.set(anime.id, resolve(anime, pickMatch(anime, results[index] ?? [])));
          });
        }
        done += batch.length;
        console.log(`  dicari ${Math.min(done, queue.length)}/${queue.length}`);
        await new Promise((resolve) => setTimeout(resolve, SEARCH_DELAY_MS));
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(SEARCH_PARALLEL, Math.max(batches.length, 1)) }, () => lane()),
    );
  };

  await searchRound(
    candidates.filter((anime) => !resolutions.has(anime.id)),
    0,
  );

  // Putaran kedua: kandidat yang belum ketemu dicoba dengan judul alternatif.
  const retryTargets = candidates.filter(
    (anime) => Boolean(anime.titles[1]) && resolutions.get(anime.id)?.kind === "unknown",
  );
  if (retryTargets.length > 0) {
    console.log(`coba judul alternatif: ${retryTargets.length}`);
    await searchRound(retryTargets, 1);
  }

  console.log(`pencarian per judul: ${searched}, total tercapai: ${resolutions.size}`);

  const updates: Update[] = [];
  let cleared = 0;
  let unknown = 0;
  const perDay = new Map<number, number>();

  for (const [id, resolution] of resolutions) {
    const anime = byId.get(id);
    if (!anime) continue;
    if ((process.env.DEBUG_IDS ?? "").split(",").includes(id)) {
      console.log("debug", id, anime.titles.join(" / "), JSON.stringify(resolution));
    }

    if (resolution.kind === "unknown") {
      unknown += 1;
      continue;
    }

    if (resolution.kind === "clear") {
      if (
        anime.airingDay !== null ||
        anime.airingTime !== null ||
        anime.airingStatus !== resolution.status ||
        anime.airingEpisode !== null ||
        anime.airingAt !== null
      ) {
        updates.push({ id, day: null, time: null, status: resolution.status, episode: null, airingAt: null });
        cleared += 1;
      }
      continue;
    }

    perDay.set(resolution.day, (perDay.get(resolution.day) ?? 0) + 1);
    if (
      anime.airingDay !== resolution.day ||
      anime.airingTime !== resolution.time ||
      anime.airingStatus !== resolution.status ||
      anime.airingEpisode !== resolution.episode ||
      anime.airingAt !== resolution.airingAt
    ) {
      updates.push({
        id,
        day: resolution.day,
        time: resolution.time,
        status: resolution.status,
        episode: resolution.episode,
        airingAt: resolution.airingAt,
      });
    }
  }

  console.log(`perlu update: ${updates.length} (hapus jadwal basi: ${cleared}, tidak diketahui: ${unknown})`);
  console.log("per hari:", DAY_NAMES.map((name, index) => `${name}=${perDay.get(index) ?? 0}`).join(" "));
  for (const update of updates.slice(0, 5)) {
    const anime = byId.get(update.id);
    const label = update.day === null ? "(dihapus)" : `${DAY_NAMES[update.day]} ${update.time}`;
    console.log(`  contoh: ${anime?.titles[0] ?? update.id} -> ${label}`);
  }

  if (OUT_ARG) {
    const entries: { id: string; day: number; time: string; episode: number | null; airingAt: number | null }[] =
      [];
    for (const [id, resolution] of resolutions) {
      if (resolution.kind === "schedule" && resolution.status === "RELEASING") {
        entries.push({
          id,
          day: resolution.day,
          time: resolution.time,
          episode: resolution.episode,
          airingAt: resolution.airingAt,
        });
      }
    }
    writeFileSync(
      OUT_ARG,
      JSON.stringify({ updatedAt: Math.floor(Date.now() / 1000), entries }, null, 0),
    );
    console.log(`jadwal JSON: ${entries.length} entri -> ${OUT_ARG}`);
    return;
  }

  if (DRY || OFFLINE) {
    console.log("(dry-run, tidak ada perubahan ditulis)");
    return;
  }

  const client = createAnimeHubTursoClient();
  await ensureTursoSchema(client);
  const updatedAt = Math.floor(Date.now() / 1000);
  for (const update of updates) {
    await client.execute({
      sql: `UPDATE anime
               SET airing_day = ?, airing_time = ?, airing_status = ?,
                   airing_episode = ?, airing_at = ?, airing_updated_at = ?
             WHERE id = ?`,
      args: [
        update.day,
        update.time,
        update.status,
        update.episode,
        update.airingAt,
        updatedAt,
        update.id,
      ],
    });
  }
  client.close();
  console.log(`selesai: ${updates.length} baris diperbarui`);
}

void main().catch((error) => {
  console.error(error);
  process.exit(1);
});

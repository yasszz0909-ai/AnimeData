import { randomUUID } from "node:crypto";

import type { AnimeSourceAdapter, SourceSection } from "./lib/animehub/adapter";
import type { ClaimedJob } from "./lib/animehub/turso/backend";
import type { SourceStatus } from "./lib/animehub/types";
import { createWorkerStore } from "./lib/animehub/worker-store";
import { createAdapter, SUPPORTED_SOURCE_KEYS } from "./sources";
import { startProxyRotation } from "./lib/animehub/proxy";
const MAX_ATTEMPTS = Number(process.env.WORKER_MAX_ATTEMPTS ?? 8);
const MAX_JOBS = Number(process.env.WORKER_MAX_JOBS ?? 400);
const MAX_RUNTIME_MS = Number(process.env.WORKER_MAX_RUNTIME_MS ?? 5.5 * 60 * 60 * 1000);
const LEASE_MS = Number(process.env.WORKER_LEASE_MS ?? 15 * 60 * 1000);
const MAX_DISCOVERY_PAGE = Number(process.env.MAX_DISCOVERY_PAGE ?? 240);
const CONCURRENCY = Math.max(1, Number(process.env.WORKER_CONCURRENCY ?? 3));
const IDLE_WAIT_MS = 180_000;
// Jalur cepat OnGoing: tiap 15 menit, detail anime ONGOING + halaman discover
// "ongoing" halaman 1 diulang supaya episode baru cepat ketahuan.
const HOT_INTERVAL_MS = Math.max(60_000, Number(process.env.WORKER_HOT_INTERVAL_MS ?? 15 * 60 * 1000));
const HOT_LIMIT = Math.max(0, Number(process.env.WORKER_HOT_LIMIT ?? 40));
const NON_ANIME_TYPE = /\b(live[\s-]?action|tokusatsu|dorama)\b/i;
// Bump this when old episode identifiers must be re-verified. The prefix
// creates fresh episodeSources and verification jobs without touching the
// historical rows, so previously deferred work cannot block completeness.
const EPISODE_KEY_PREFIX = process.env.EPISODE_KEY_PREFIX?.trim() ?? "";
const SOURCE_ALLOWLIST = new Set(
  (process.env.WORKER_SOURCE_ALLOWLIST ?? "")
    .split(",")
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean)
);
// Optional: run a worker for one job type only ("verify", "detail",
// "discover"). Separate processes for verify and detail can be scaled
// independently without either starving the other.
const JOB_TYPE_ALLOWLIST = new Set(
  (process.env.WORKER_JOB_TYPES ?? "")
    .split(",")
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean)
);
// Sebaran sumber: tanpa ini semua slot bisa memilih job dari satu sumber yang
// sama (yang paling lama antrenya) sehingga sumber lain menganggur. Kosongkan
// WORKER_SOURCE_ROTATION untuk mematikan fitur.
const SOURCE_ROTATION = (process.env.WORKER_SOURCE_ROTATION ?? SUPPORTED_SOURCE_KEYS.join(","))
  .split(",")
  .map((value) => value.trim().toLowerCase())
  .filter(Boolean);

function isSourceAllowed(sourceKey: string) {
  return (
    SOURCE_ALLOWLIST.size === 0 || SOURCE_ALLOWLIST.has(sourceKey.toLowerCase())
  );
}

function requireEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Environment ${name} belum diset`);
  return value;
}

const rawDatabaseMode =
  process.env.ANIMEHUB_DATABASE?.trim().toLowerCase() || "turso";
if (rawDatabaseMode !== "turso") {
  throw new Error(
    `ANIMEHUB_DATABASE tidak dikenal: ${rawDatabaseMode} (hanya "turso")`,
  );
}
const collectorToken = requireEnv("COLLECTOR_TOKEN");
const store = createWorkerStore({ collectorToken });
const workerId = `gha-${process.env.GITHUB_RUN_ID ?? "local"}-${randomUUID()}`;
const startedAt = Date.now();
const adapters = new Map<string, AnimeSourceAdapter>();

function getAdapter(sourceKey: string): AnimeSourceAdapter | null {
  const existing = adapters.get(sourceKey);
  if (existing) return existing;
  const adapter = createAdapter(sourceKey);
  if (adapter) adapters.set(sourceKey, adapter);
  return adapter;
}

interface VerifyPayload {
  animeId: string;
  episodeId: string;
  sourceEpisodeUrl: string;
}

function retryDelayMs(attempts: number, message?: string): number {
  const base = Math.min(
    60 * 60 * 1000,
    5 * 60 * 1000 * 2 ** Math.max(attempts - 1, 0)
  );
  // 403/429 atau sumber yang sedang dimatikan butuh jeda lebih panjang.
  const blocked =
    typeof message === "string" &&
    /\((403|429)\)|dinonaktifkan sementara|belum tersedia/i.test(message);
  return blocked ? Math.min(60 * 60 * 1000, base * 3) : base;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// Pemutus sirkuit per sumber untuk satu kali proses worker. Sumber yang
// berturut-turut gagal karena diblokir/mati tidak boleh menghabiskan slot
// yang seharusnya dipakai sumber sehat. Setelah jeda, sumber dicoba lagi.
const breaker = new Map<string, { fails: number; until: number }>();
const BREAKER_THRESHOLD = Number(process.env.WORKER_BREAKER_THRESHOLD ?? 5);
const BREAKER_COOLDOWN_MS = Number(
  process.env.WORKER_BREAKER_COOLDOWN_MS ?? 20 * 60 * 1000
);
// Hanya gangguan tingkat sumber (diblokir / kena batas laju / jaringan) yang
// boleh membuka breaker. Error tingkat item (404, 400, "judul tidak ditemukan",
// "server belum tersedia") tidak boleh menghentikan seluruh sumber.
const SOURCE_BLOCK_ERROR =
  /\((?:403|429|5\d\d)\)|fetch failed|aborted|waktu pemeriksaan/i;

function breakerAllows(sourceKey: string): boolean {
  const state = breaker.get(sourceKey);
  return !state || state.until <= Date.now();
}

function recordSourceOutcome(sourceKey: string, ok: boolean, message?: string) {
  if (ok) {
    // Satu sukses tidak boleh menghapus seluruh rekor gagal: saat sumber
    // diblokir sebagian, keberhasilan sesekali membuat breaker tidak pernah
    // terbuka (oploverz 403 ratusan kali dalam satu run). Kurangi bertahap.
    const state = breaker.get(sourceKey);
    if (state) {
      state.fails = Math.max(0, state.fails - 1);
      if (state.fails === 0) breaker.delete(sourceKey);
      else breaker.set(sourceKey, state);
    }
    return;
  }
  if (!message || !SOURCE_BLOCK_ERROR.test(message)) return;
  const state = breaker.get(sourceKey) ?? { fails: 0, until: 0 };
  state.fails += 1;
  if (state.fails >= BREAKER_THRESHOLD) {
    state.until = Date.now() + BREAKER_COOLDOWN_MS;
    state.fails = 0;
    console.log(
      `[breaker] ${sourceKey} diistirahatkan ${Math.round(BREAKER_COOLDOWN_MS / 60000)} menit: ${message}`
    );
  }
  breaker.set(sourceKey, state);
}

function activeSources(): string[] {
  const pool =
    SOURCE_ALLOWLIST.size > 0 ? [...SOURCE_ALLOWLIST] : [...SOURCE_ROTATION];
  const healthy = pool.filter(breakerAllows);
  return healthy.length > 0 ? healthy : pool;
}

async function seedInitialJobs() {
  for (const sourceKey of SUPPORTED_SOURCE_KEYS) {
    if (!isSourceAllowed(sourceKey)) continue;
    for (const section of ["ongoing", "completed"] as SourceSection[]) {
      await store.enqueueJob({
        sourceKey,
        type: "discover",
        dedupeKey: `discover:${sourceKey}:${section}:1`,
        payload: { section, page: 1 },
      });
    }
  }

  // Failed verification jobs are retryable when a host or an episode page is
  // temporarily unavailable. Requeue only after a cooldown, and only for
  // sources that this worker is allowed to access.
  const allowedSources = SUPPORTED_SOURCE_KEYS.filter(isSourceAllowed);
  // Job yang sudah beberapa kali diantrekan ulang dan tetap gagal berhenti
  // dicoba selamanya (dead-letter) supaya antrean tidak berputar di sumber
  // yang memblokir permanen.
  const maxRequeues = Math.max(0, Number(process.env.WORKER_MAX_REQUEUES ?? 3));
  const requeued = await store.requeueFailedVerifications({
    olderThanMs: 6 * 60 * 60 * 1000,
    sourceKeys: allowedSources,
    maxRequeues,
  });
  if (requeued?.requeued) {
    console.log(`Requeue ${requeued.requeued} verifikasi yang sebelumnya gagal`);
  }

  // Detail/discovery yang gagal karena 403 bisa dicoba lagi setelah sehari.
  const requeuedCatalog = await store.requeueFailedVerifications({
    olderThanMs: 24 * 60 * 60 * 1000,
    sourceKeys: allowedSources,
    types: ["detail", "discover"],
    maxRequeues,
  });
  if (requeuedCatalog?.requeued) {
    console.log(
      `Requeue ${requeuedCatalog.requeued} job katalog yang sebelumnya gagal`,
    );
  }
}

async function resumeStalledDiscovery() {
  for (const sourceKey of SUPPORTED_SOURCE_KEYS) {
    if (!isSourceAllowed(sourceKey)) continue;
    for (const section of ["ongoing", "completed"] as SourceSection[]) {
      const latest = await store.latestDiscoveryPage({ sourceKey, section });
      if (!latest) continue;

      // A page that failed while this source was temporarily blocked stops the
      // whole chain (the next page is only queued after a page succeeds).
      if (latest.status === "FAILED") {
        const requeued = await store.requeueDiscoveryPage({
          sourceKey,
          section,
          page: latest.page,
        });
        if (requeued) {
          console.log(
            `Lanjutkan discovery ${sourceKey} ${section} halaman ${latest.page}`,
          );
        }
      }

      const nextPage = latest.page + 1;
      if (nextPage > MAX_DISCOVERY_PAGE) continue;
      const result = (await store.enqueueJob({
        sourceKey,
        type: "discover",
        dedupeKey: `discover:${sourceKey}:${section}:${nextPage}`,
        payload: { section, page: nextPage },
      })) as { created?: boolean } | undefined;
      if (result?.created) {
        console.log(
          `Antre discovery ${sourceKey} ${section} halaman ${nextPage}`,
        );
      }
    }
  }
}

async function enqueueNextPage(
  sourceKey: string,
  section: SourceSection,
  currentPage: number
) {
  const nextPage = currentPage + 1;
  if (nextPage > MAX_DISCOVERY_PAGE) return;

  await store.enqueueJob({
    sourceKey,
    type: "discover",
    dedupeKey: `discover:${sourceKey}:${section}:${nextPage}`,
    payload: { section, page: nextPage },
  });
}

async function processDiscover(job: ClaimedJob) {
  const payload = job.payload as {
    section?: SourceSection;
    page?: number;
  };
  if (
    (payload.section !== "ongoing" && payload.section !== "completed") ||
    !Number.isInteger(payload.page) ||
    Number(payload.page) < 1
  ) {
    throw new Error("Payload discovery tidak valid");
  }

  const pageNumber = Number(payload.page);
  const adapter = getAdapter(job.sourceKey);
  if (!adapter) throw new Error(`Sumber belum didukung: ${job.sourceKey}`);

  const page = await adapter.discoverPage(payload.section, pageNumber);
  // Kartu rusak di halaman sumber kadang menautkan berkas gambar sehingga
  // judulnya menjadi "103219l.jpg". Buang di satu titik ini agar semua
  // adapter terlindungi dan katalog tidak terisi baris sampah.
  const usable = page.items.filter(
    (item) => item.title && !/\.(?:jpe?g|png|webp|gif|avif)$/i.test(item.title.trim())
  );
  await store.upsertDiscoveryBatch({
    sourceKey: job.sourceKey,
    items: usable.map((item) => ({
      sourceAnimeKey: item.sourceId,
      sourceUrl: item.sourceUrl,
      title: item.title,
      posterUrl: item.posterUrl ?? undefined,
      sourceStatus: item.sourceStatus,
      latestEpisodeLabel: item.latestEpisodeLabel ?? undefined,
    })),
  });

  if (page.hasNextPage) {
    await enqueueNextPage(job.sourceKey, payload.section, page.page);
  }

  return { section: payload.section, page: page.page, items: page.items.length };
}

async function processDetail(job: ClaimedJob) {
  const payload = job.payload as {
    sourceAnimeKey?: string;
    fallbackStatus?: SourceStatus;
  };
  if (!payload.sourceAnimeKey) {
    throw new Error("Payload detail tidak memiliki sourceAnimeKey");
  }

  const adapter = getAdapter(job.sourceKey);
  if (!adapter) throw new Error(`Sumber belum didukung: ${job.sourceKey}`);

  const fallbackStatus =
    payload.fallbackStatus === "COMPLETED" || payload.fallbackStatus === "UPCOMING"
      ? payload.fallbackStatus
      : "ONGOING";
  const detail = await adapter.fetchAnimeDetail(
    payload.sourceAnimeKey,
    fallbackStatus
  );

  if (
    (detail.type && NON_ANIME_TYPE.test(detail.type)) ||
    NON_ANIME_TYPE.test(detail.title) ||
    detail.genres.some((genre) => NON_ANIME_TYPE.test(genre))
  ) {
    return {
      title: detail.title,
      skipped: "non-anime",
      type: detail.type,
    };
  }

  const result = await store.applyAnimeDetail({
    sourceKey: job.sourceKey,
    sourceAnimeKey: detail.sourceId,
    sourceUrl: detail.sourceUrl,
    title: detail.title,
    alternativeTitle: detail.alternativeTitle ?? undefined,
    synopsis: detail.synopsis || undefined,
    posterUrl: detail.posterUrl ?? undefined,
    type: detail.type ?? undefined,
    year: detail.year ?? undefined,
    totalEpisodes: detail.totalEpisodes ?? undefined,
    genres: detail.genres,
    sourceStatus: detail.sourceStatus,
    hot: (job.payload as { hot?: boolean }).hot === true,
    episodes: detail.episodes.map((episode) => ({
      sourceEpisodeKey: `${
        (job.payload as { episodeKeyPrefix?: string }).episodeKeyPrefix ??
        EPISODE_KEY_PREFIX
      }${episode.sourceId}`,
      sourceUrl: episode.sourceUrl,
      title: episode.title,
      number: episode.number,
      kind: episode.kind,
    })),
  });

  return { title: detail.title, episodes: detail.episodes.length, ...result };
}

async function processVerify(job: ClaimedJob) {
  const payload = job.payload as Partial<VerifyPayload>;
  if (!payload.sourceEpisodeUrl) {
    throw new Error("Payload verifikasi tidak memiliki sourceEpisodeUrl");
  }
  if (!payload.animeId || !payload.episodeId) {
    throw new Error("Payload verifikasi tidak memiliki animeId atau episodeId");
  }

  const adapter = getAdapter(job.sourceKey);
  if (!adapter) throw new Error(`Sumber belum didukung: ${job.sourceKey}`);

  const resolution = await adapter.resolveEpisodeStream(
    payload.sourceEpisodeUrl,
    (stage) => console.log(`[verify] ${stage}`)
  );
  if (resolution.playbackMode === "embed") {
    return await store.saveEmbedStream({
      animeId: payload.animeId,
      episodeId: payload.episodeId,
      sourceKey: job.sourceKey,
      quality: resolution.quality,
      server: resolution.server,
      embedUrl: resolution.embedUrl,
    });
  }

  const expiresAt = resolution.expiresAt
    ? Date.parse(resolution.expiresAt)
    : Date.now() + 45 * 60 * 1000;

  return await store.saveStream({
    animeId: payload.animeId,
    episodeId: payload.episodeId,
    sourceKey: job.sourceKey,
    quality: resolution.quality,
    server: resolution.server,
    embedUrl: resolution.embedUrl,
    mediaUrl: resolution.mediaUrl,
    mediaType: resolution.mediaType,
    headers: resolution.headers,
    bytesVerified: resolution.bytesVerified,
    expiresAt,
  });
}

async function completeJob(
  job: ClaimedJob,
  status: "DONE" | "QUEUED" | "FAILED",
  lastError?: string
) {
  const nextRunAt =
    status === "QUEUED"
      ? Date.now() + retryDelayMs(job.attempts, lastError)
      : undefined;
  await store.completeJob({
    jobId: job.id,
    status,
    nextRunAt,
    lastError,
  });
}

async function markVerificationFailure(job: ClaimedJob, error: string) {
  const payload = job.payload as Partial<VerifyPayload>;
  if (!payload.episodeId) return;

  await store.markVerificationFailure({
    episodeId: payload.episodeId,
    error,
    nextVerificationAt: Date.now() + retryDelayMs(job.attempts, error),
  });
}

async function processJob(job: ClaimedJob) {
  if (job.type === "discover") return processDiscover(job);
  if (job.type === "detail") return processDetail(job);
  if (job.type === "verify") return processVerify(job);
  throw new Error(`Tipe job tidak dikenal: ${String(job.type)}`);
}

async function main() {
  console.log(`Worker ${workerId} mulai concurrency=${CONCURRENCY}`);
  startProxyRotation();
  let processed = 0;
  let failed = 0;
  let lastActivityAt = Date.now();

  // Starting the workflow is enough to begin the crawl. Dedupe keys make this
  // safe even when the workflow is triggered repeatedly.
  if (JOB_TYPE_ALLOWLIST.size === 0 || JOB_TYPE_ALLOWLIST.has("discover")) {
    await seedInitialJobs();
    await resumeStalledDiscovery();
  }

  // Jalur cepat OnGoing (hot lane). Berjalan di latar: mengembalikan detail
  // anime ONGOING + discover halaman 1 ke antrean dengan prioritas tertinggi
  // sehingga episode baru tampil tanpa menunggu siklus penuh 76 menit.
  let hotTimer: ReturnType<typeof setInterval> | undefined;
  if (HOT_LIMIT > 0 && (JOB_TYPE_ALLOWLIST.size === 0 || JOB_TYPE_ALLOWLIST.has("detail"))) {
    const hotTick = async () => {
      try {
        const result = await store.requeueOngoingHotLane({
          sourceKeys: activeSources(),
          olderThanMs: HOT_INTERVAL_MS,
          limit: HOT_LIMIT,
        });
        if (result.details || result.discovers) {
          console.log(
            `[hot] ${result.details} detail + ${result.discovers} discover ONGOING diulang`
          );
        }
      } catch (error) {
        console.error(`[hot] gagal: ${errorMessage(error)}`);
      }
    };
    await hotTick();
    hotTimer = setInterval(() => void hotTick(), HOT_INTERVAL_MS);
  }

  const runSlot = async (slot: number) => {
    const slotWorkerId = `${workerId}-${slot}`;
    // Sebar awal tiap slot supaya 24 klaim tidak bertabrakan di saat yang sama.
    if (slot > 0) await new Promise((resolve) => setTimeout(resolve, slot * 120));
    // Rotasi sumber selalu dipakai bila ada lebih dari satu sumber aktif.
    // Tanpa ini satu sumber dengan next_run_at paling lama (mis. otakudesu
    // detail) memborong seluruh slot detail, sehingga animeindo — yang
    // antrean detailnya terbesar — tidak pernah maju.
    const useRotation =
      SOURCE_ALLOWLIST.size > 1 || SOURCE_ROTATION.length > 1;
    // Detail dan verify dirotasi bergantian. Tanpa ini antrean detail yang
    // menumpuk (next_run_at paling lama) selalu menang klaim dan job verify
    // tidak pernah terpanggil, sehingga judul tidak pernah jadi PLAYABLE.
    // Porsi verify diperbesar (2 dari 3 giliran): laporan status menunjukkan
    // ~85% job yang selesai adalah detail, padahal yang menaikkan judul ke
    // PLAYABLE hanyalah verify. Detail tetap dapat giliran tiap putaran ke-3.
    const typeLanes: (string[] | undefined)[] = JOB_TYPE_ALLOWLIST.size
      ? [[...JOB_TYPE_ALLOWLIST]]
      : [["verify"], ["verify"], ["detail", "discover"]];
    let round = 0;
    while (
      processed + failed < MAX_JOBS &&
      Date.now() - startedAt < MAX_RUNTIME_MS
    ) {
      let jobs: ClaimedJob[] = [];
      const laneType = typeLanes[(slot + round) % typeLanes.length];
      const pool = activeSources();
      const preferredSource = useRotation
        ? [pool[(slot + round) % pool.length]!]
        : SOURCE_ALLOWLIST.size
          ? pool
          : undefined;
      round += 1;
      try {
        jobs = await store.claimJobs({
          workerId: slotWorkerId,
          limit: 1,
          leaseMs: LEASE_MS,
          sourceKeys: preferredSource,
          types: laneType,
        });
        if (jobs.length === 0 && useRotation) {
          // Sumber giliran kosong: ambil job apa pun supaya slot tidak diam.
          jobs = await store.claimJobs({
            workerId: slotWorkerId,
            limit: 1,
            leaseMs: LEASE_MS,
            types: laneType,
          });
        }
        if (jobs.length === 0 && !JOB_TYPE_ALLOWLIST.size) {
          // Giliran tipe ini kosong: ambil tipe lain supaya slot tidak diam.
          jobs = await store.claimJobs({
            workerId: slotWorkerId,
            limit: 1,
            leaseMs: LEASE_MS,
            sourceKeys: preferredSource,
          });
        }
      } catch (claimError) {
        console.error(`Klaim job gagal (slot ${slot}): ${errorMessage(claimError)}`);
        await new Promise((resolve) => setTimeout(resolve, 2_000 + Math.random() * 2_000));
        continue;
      }

      if (jobs.length === 0) {
        if (Date.now() - lastActivityAt > IDLE_WAIT_MS) break;
        await new Promise((resolve) => setTimeout(resolve, 1_500));
        continue;
      }

      const job = jobs[0];
      if (!job) continue;
      lastActivityAt = Date.now();

      console.log(
        `Job ${job.id} slot=${slot} type=${job.type} source=${job.sourceKey} attempts=${job.attempts}`
      );

      // When access to some sources is blocked from the runner, their backlog
      // can keep every worker busy while accessible sources never get a turn.
      // Let an allowlist drain those jobs quickly (without network work) so
      // Samehadaku/Oploverz can keep publishing. Data and titles stay in the
      // database; a later all-source run can queue verification again.
      if (!isSourceAllowed(job.sourceKey)) {
        const message = `Sumber ${job.sourceKey} dinonaktifkan sementara`;
        console.log(`Lewati ${job.id}: ${message}`);
        try {
          await completeJob(job, "FAILED", message);
        } catch (completeError) {
          console.error(
            `Gagal melewati job ${job.id}: ${errorMessage(completeError)}`
          );
        }
        lastActivityAt = Date.now();
        continue;
      }

      try {
        const result = await processJob(job);
        await completeJob(job, "DONE");
        recordSourceOutcome(job.sourceKey, true);
        processed += 1;
        console.log(`Selesai: ${JSON.stringify(result)}`);
      } catch (error) {
        failed += 1;
        const message = errorMessage(error);
        recordSourceOutcome(job.sourceKey, false, message);
        console.error(`Gagal ${job.id}: ${message}`);

        try {
          if (job.type === "verify") {
            await markVerificationFailure(job, message);
            // Tautan mati (404): minta detail disegarkan agar daftar episode
            // yang baru ter-antre ulang. Dibatasi 12 jam per judul-sumber.
            if (/\(404\)/.test(message)) {
              const payload = job.payload as Partial<VerifyPayload>;
              if (payload.episodeId) {
                const requeued = await store.requeueDetailForDeadLink({
                  sourceKey: job.sourceKey,
                  episodeId: payload.episodeId,
                });
                if (requeued) {
                  console.log(
                    `Auto-heal: detail disegarkan untuk ${job.sourceKey} episode ${payload.episodeId}`
                  );
                }
              }
            }
          }
          // Kegagalan struktural: halaman episode terbaca normal tetapi tidak
          // memuat embed sama sekali, atau server player sumber memang belum
          // tersedia. Mengulang 8 kali hanya membakar slot klaim, jadi
          // langsung ditutup sebagai FAILED.
          const structural =
            /Tidak ada embed .* di halaman episode|Server player .* belum tersedia/i.test(
              message
            );
          if (structural || job.attempts >= MAX_ATTEMPTS) {
            await completeJob(job, "FAILED", message);
          } else {
            await completeJob(job, "QUEUED", message);
          }
        } catch (completeError) {
          console.error(
            `Gagal memperbarui job ${job.id}: ${errorMessage(completeError)}`
          );
        }
      }

      lastActivityAt = Date.now();
    }
  };

  await Promise.all(
    Array.from({ length: CONCURRENCY }, (_, slot) => runSlot(slot))
  );
  if (hotTimer) clearInterval(hotTimer);

  console.log(
    JSON.stringify({
      workerId,
      processed,
      failed,
      elapsedMs: Date.now() - startedAt,
      idle: processed + failed === 0,
    })
  );
}

await main();

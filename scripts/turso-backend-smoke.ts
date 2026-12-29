import { pathToFileURL } from "node:url";

import { createClient, type Transaction } from "@libsql/client";

import {
  applyAnimeDetail,
  claimJobs,
  completeJob,
  enqueueJob,
  markVerificationFailure,
  requeueFailedVerifications,
  saveEmbedStream,
  saveStream,
  upsertDiscoveryBatch,
  type SourceEpisode,
} from "../src/lib/animehub/turso/backend";

const path = process.argv[2];
if (!path) throw new Error("Pemakaian: tsx scripts/turso-backend-smoke.ts <file-db>");

const token = "local-smoke-token";
process.env.COLLECTOR_TOKEN = token;
const client = createClient({ url: pathToFileURL(path).href });
const stamp = Date.now();
const now = Date.now();

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`GAGAL: ${message}`);
}

function episode(number: number, sourceEpisodeKey: string): SourceEpisode {
  return {
    kind: "regular",
    sourceEpisodeKey,
    sourceUrl: `https://example.test/episode/${sourceEpisodeKey}`,
    title: `Episode ${number}`,
    number,
  };
}

async function withTx<T>(fn: (tx: Transaction) => Promise<T>): Promise<T> {
  const tx = await client.transaction("write");
  try {
    const result = await fn(tx);
    await tx.commit();
    return result;
  } catch (error) {
    await tx.rollback().catch(() => undefined);
    throw error;
  }
}

try {
  const filtered = await claimJobs(client, {
    token,
    workerId: `smoke-${stamp}`,
    limit: 1,
    leaseMs: 120_000,
    sourceKeys: ["oploverz"],
  });
  assert(
    filtered.every((job) => job.sourceKey === "oploverz"),
    "claimJobs memfilter source",
  );
  for (const job of filtered) {
    await completeJob(client, {
      token,
      jobId: job.id,
      status: "QUEUED",
      nextRunAt: now + 60 * 60 * 1000,
    });
  }
  const none = await claimJobs(client, {
    token,
    workerId: `smoke-${stamp}`,
    limit: 1,
    sourceKeys: ["__tidak_ada__"],
  });
  assert(none.length === 0, "claimJobs source tak dikenal kosong");
  console.log("claim/complete: ok", { filtered: filtered.length });

  const dedupeKey = `smoke:enqueue:${stamp}`;
  const first = await enqueueJob(client, {
    token,
    sourceKey: "smoke-source",
    type: "discover",
    dedupeKey,
    payload: { page: 1 },
  });
  const second = await enqueueJob(client, {
    token,
    sourceKey: "smoke-source",
    type: "discover",
    dedupeKey,
    payload: { page: 1 },
  });
  assert(
    first.created && !second.created && first.jobId === second.jobId,
    "enqueueJob dedupe",
  );
  await completeJob(client, { token, jobId: first.jobId, status: "DONE" });
  console.log("enqueue dedupe: ok");

  const discoverKey = `smoke-anime-${stamp}`;
  await withTx((tx) =>
    upsertDiscoveryBatch(tx, {
      token,
      sourceKey: "smoke-source",
      items: [
        {
          sourceAnimeKey: discoverKey,
          sourceUrl: `https://example.test/anime/${discoverKey}`,
          title: `Uji Discovery Backend ${stamp}`,
          posterUrl: "https://example.test/poster.jpg",
          sourceStatus: "ONGOING",
        },
      ],
    }),
  );
  const discovered = await client.execute({
    sql: "SELECT id, publication_status FROM anime WHERE title = ?",
    args: [`Uji Discovery Backend ${stamp}`],
  });
  assert(discovered.rows.length === 1, "discovery membuat anime");
  const discoverJob = await client.execute({
    sql: "SELECT id FROM jobs WHERE dedupe_key = ?",
    args: [`detail:smoke-source:${discoverKey}`],
  });
  assert(discoverJob.rows.length === 1, "discovery membuat detail job");
  console.log("discovery: ok");

  const sourceAnimeKey = `smoke-detail-${stamp}`;
  const detailInput = {
    token,
    sourceKey: "samehadaku",
    sourceAnimeKey,
    sourceUrl: `https://example.test/anime/${sourceAnimeKey}`,
    title: `Uji Detail Backend ${stamp}`,
    alternativeTitle: "Backend Test",
    synopsis: "Sinopsis uji.",
    posterUrl: "https://example.test/poster.jpg",
    type: "TV",
    year: 2026,
    totalEpisodes: 3,
    genres: ["Action", "Action"],
    sourceStatus: "ONGOING" as const,
    episodes: [
      episode(1, `${sourceAnimeKey}-1`),
      episode(2, `${sourceAnimeKey}-2`),
      episode(3, `${sourceAnimeKey}-3`),
    ],
  };
  const firstDetail = await withTx((tx) => applyAnimeDetail(tx, detailInput));
  const secondDetail = await withTx((tx) => applyAnimeDetail(tx, detailInput));
  assert(firstDetail.createdEpisodes === 3, "detail membuat 3 episode");
  assert(firstDetail.createdEpisodeSources === 3, "detail membuat 3 episode source");
  assert(firstDetail.queuedVerifications === 3, "detail mengantrekan 3 verifikasi");
  assert(firstDetail.publicationStatus === "HIDDEN", "detail tanpa stream tidak playable");
  assert(secondDetail.createdEpisodes === 0, "detail ulang tidak membuat episode");
  assert(secondDetail.createdEpisodeSources === 0, "detail ulang tidak membuat source");
  assert(secondDetail.queuedVerifications === 0, "detail ulang tidak membuat job");
  console.log("detail idempoten: ok");

  const episodes = await client.execute({
    sql: "SELECT id, episode_key FROM episodes WHERE anime_id = ? ORDER BY number ASC",
    args: [firstDetail.animeId],
  });
  assert(episodes.rows.length === 3, "3 episode tersimpan");
  const [ep1, ep2, ep3] = episodes.rows.map((row) => String(row.id));

  const firstStream = await withTx((tx) =>
    saveStream(tx, {
      token,
      animeId: firstDetail.animeId,
      episodeId: ep1!,
      sourceKey: "samehadaku",
      quality: "720p",
      server: "smoke",
      mediaUrl: "https://example.test/video-1.mp4",
      mediaType: "mp4",
      headers: { "User-Agent": "smoke" },
      bytesVerified: 1,
      expiresAt: now + 60 * 60 * 1000,
    }),
  );
  assert(
    firstStream.publicationStatus === "PLAYABLE",
    "stream pertama membuat PLAYABLE",
  );
  const secondStream = await withTx((tx) =>
    saveStream(tx, {
      token,
      animeId: firstDetail.animeId,
      episodeId: ep1!,
      sourceKey: "samehadaku",
      quality: "720p",
      server: "smoke",
      mediaUrl: "https://example.test/video-1b.mp4",
      mediaType: "mp4",
      headers: {},
      bytesVerified: 1,
      expiresAt: now + 60 * 60 * 1000,
    }),
  );
  assert(
    secondStream.publicationStatus === "PLAYABLE",
    "stream pengganti tetap PLAYABLE",
  );
  const activeEp1 = await client.execute({
    sql: "SELECT COUNT(*) AS count FROM streams WHERE episode_id = ? AND source_key = 'samehadaku' AND stale_at IS NULL",
    args: [ep1!],
  });
  const allEp1 = await client.execute({
    sql: "SELECT COUNT(*) AS count FROM streams WHERE episode_id = ? AND source_key = 'samehadaku'",
    args: [ep1!],
  });
  assert(Number(activeEp1.rows[0]!.count) === 1, "hanya satu stream aktif");
  assert(Number(allEp1.rows[0]!.count) === 2, "stream lama disimpan sebagai stale");
  console.log("stream direct dan stale: ok");

  const embed = await withTx((tx) =>
    saveEmbedStream(tx, {
      token,
      animeId: firstDetail.animeId,
      episodeId: ep2!,
      sourceKey: "samehadaku",
      quality: "480p",
      server: "smoke-embed",
      embedUrl: "https://example.test/embed/2",
    }),
  );
  assert(embed.publicationStatus === "PLAYABLE", "embed stream membuat PLAYABLE");
  assert(embed.playbackMode === "embed", "embed playbackMode");
  console.log("stream embed: ok");

  await markVerificationFailure(client, {
    token,
    episodeId: ep3!,
    error: "uji gagal verifikasi",
    nextVerificationAt: now + 60 * 60 * 1000,
  });
  const failedEpisode = await client.execute({
    sql: "SELECT status, last_error FROM episodes WHERE id = ?",
    args: [ep3!],
  });
  assert(failedEpisode.rows[0]!.status === "PENDING", "markVerificationFailure status");
  assert(
    String(failedEpisode.rows[0]!.last_error).includes("uji gagal"),
    "markVerificationFailure error",
  );
  console.log("markVerificationFailure: ok");

  const blocked = await withTx((tx) =>
    applyAnimeDetail(tx, {
      token,
      sourceKey: "samehadaku",
      sourceAnimeKey: `smoke-blocked-${stamp}`,
      sourceUrl: `https://example.test/anime/smoke-blocked-${stamp}`,
      title: `Uji Blokir ${stamp}`,
      genres: ["Hentai"],
      sourceStatus: "ONGOING",
      episodes: [episode(1, `smoke-blocked-${stamp}-1`)],
    }),
  );
  assert(
    blocked.blocked === true && blocked.publicationStatus === "HIDDEN",
    "konten hentai diblokir",
  );
  const blockedRow = await client.execute({
    sql: "SELECT publication_status, content_policy FROM anime WHERE id = ?",
    args: [blocked.animeId],
  });
  assert(
    blockedRow.rows[0]!.content_policy === "blocked",
    "content_policy blocked tersimpan",
  );
  console.log("content policy: ok");

  const failedJobId = `jb${stamp}`;
  await client.execute({
    sql: `INSERT INTO jobs (
      id, source_key, type, status, payload, dedupe_key, attempts,
      next_run_at, last_error, created_at, updated_at
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    args: [
      failedJobId,
      "smoke-requeue",
      "verify",
      "FAILED",
      "{}",
      `smoke:requeue:${stamp}`,
      2,
      now,
      "uji",
      now - 10_000,
      now - 10_000,
    ],
  });
  const requeued = await requeueFailedVerifications(client, {
    token,
    sourceKeys: ["smoke-requeue"],
  });
  assert(requeued.requeued === 1, "requeue satu job verifikasi");
  const requeuedRow = await client.execute({
    sql: "SELECT status, attempts FROM jobs WHERE id = ?",
    args: [failedJobId],
  });
  assert(
    requeuedRow.rows[0]!.status === "QUEUED" &&
      Number(requeuedRow.rows[0]!.attempts) === 0,
    "job requeue direset",
  );
  console.log("requeue verifikasi: ok");

  const version = await client.execute(
    "SELECT version FROM catalog_version WHERE id = 1",
  );
  console.log("catalog_version:", version.rows[0]!.version);
  console.log("SEMUA SMOKE TEST LULUS");
} finally {
  client.close();
}

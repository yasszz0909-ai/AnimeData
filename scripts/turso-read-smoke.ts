import { pathToFileURL } from "node:url";

import { createClient } from "@libsql/client";

import {
  catalogGet,
  catalogList,
  catalogSearch,
  getCatalogVersion,
  playbackGetStream,
} from "../src/lib/animehub/turso/read";

const path = process.argv[2];
if (!path) throw new Error("Pemakaian: tsx scripts/turso-read-smoke.ts <file-db>");

const playbackToken = "local-playback-token";
process.env.YASHUB_PLAYBACK_TOKEN = playbackToken;
const client = createClient({ url: pathToFileURL(path).href });

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`GAGAL: ${message}`);
}

try {
  const version = await getCatalogVersion(client);
  assert(version >= 1, "catalog_version tersedia");
  console.log("catalog_version:", version);

  const firstPage = await catalogList(client, { pageSize: 5 });
  assert(firstPage.items.length === 5, "list halaman pertama 5 item");
  assert(Boolean(firstPage.nextCursor), "list punya cursor berikutnya");
  assert(
    firstPage.items.every((item) => item.publicationStatus === "PLAYABLE"),
    "list hanya PLAYABLE",
  );
  const secondPage = await catalogList(client, {
    pageSize: 5,
    cursor: firstPage.nextCursor,
  });
  const firstIds = new Set(firstPage.items.map((item) => item.id));
  assert(
    secondPage.items.every((item) => !firstIds.has(item.id)),
    "halaman kedua tidak menduplikasi item",
  );
  assert(secondPage.version === firstPage.version, "versi konsisten");
  console.log("list pagination: ok", {
    first: firstPage.items.length,
    second: secondPage.items.length,
  });

  const comingSoon = await catalogList(client, {
    publicationStatus: "COMING_SOON",
    pageSize: 50,
  });
  assert(
    comingSoon.items.every((item) => item.publicationStatus === "COMING_SOON"),
    "filter COMING_SOON",
  );
  let hiddenRejected = false;
  try {
    await catalogList(client, { publicationStatus: "HIDDEN" });
  } catch {
    hiddenRejected = true;
  }
  assert(hiddenRejected, "list HIDDEN ditolak");
  console.log("list status: ok", { comingSoon: comingSoon.items.length });

  const naruto = await catalogSearch(client, { text: "naruto", limit: 10 });
  assert(naruto.items.length > 0, "pencarian naruto menemukan hasil");
  assert(
    naruto.items.every((item) => item.publicationStatus === "PLAYABLE"),
    "pencarian hanya PLAYABLE",
  );
  const onePiece = await catalogSearch(client, { text: "one piece", limit: 10 });
  assert(onePiece.items.length > 0, "pencarian multi-kata menemukan hasil");
  const emptySearch = await catalogSearch(client, { text: "  !!!  " });
  assert(emptySearch.items.length === 0, "pencarian kosong tidak error");
  const hiddenSearch = await catalogSearch(client, {
    text: "naruto",
    publicationStatus: "HIDDEN",
  });
  assert(hiddenSearch.items.length === 0, "pencarian HIDDEN kosong");
  console.log("search: ok", {
    naruto: naruto.items.length,
    onePiece: onePiece.items.length,
  });

  const detail = await catalogGet(client, { slug: "shy-2nd-season" });
  assert(detail !== null, "detail shy-2nd-season ditemukan");
  assert(detail.anime.publicationStatus === "PLAYABLE", "detail berstatus PLAYABLE");
  assert(detail.episodes.length >= 1, "detail memuat episode terverifikasi");
  assert(
    detail.episodes.every((episode) =>
      episode.streams.every((stream) => /^[a-z0-9]+$/i.test(stream.id)),
    ),
    "ID stream alfanumerik",
  );
  assert(
    !JSON.stringify(detail).includes('"mediaUrl"'),
    "detail tidak membocorkan mediaUrl",
  );
  const missing = await catalogGet(client, { slug: "tidak-ada-slug-uji" });
  assert(missing === null, "slug tidak dikenal mengembalikan null");
  console.log("detail: ok", {
    anime: detail.anime.slug,
    episodes: detail.episodes.length,
    streams: detail.episodes.reduce(
      (count, episode) => count + episode.streams.length,
      0,
    ),
  });

  const embedStream = await client.execute({
    sql: `SELECT s.id, s.playback_mode FROM streams s
          WHERE s.stale_at IS NULL AND s.embed_url IS NOT NULL
          ORDER BY s.verified_at DESC LIMIT 1`,
  });
  const directStream = await client.execute({
    sql: `SELECT s.id FROM streams s
          WHERE s.stale_at IS NULL AND s.embed_url IS NULL AND s.expires_at > ?
          ORDER BY s.verified_at DESC LIMIT 1`,
    args: [Date.now()],
  });
  const chosen = embedStream.rows[0] ?? directStream.rows[0];
  assert(chosen, "ada stream aktif untuk uji playback");
  const playback = await playbackGetStream(client, {
    token: playbackToken,
    streamId: String(chosen.id),
  });
  assert(playback !== null, "playbackGetStream mengembalikan stream");
  assert(
    playback.streamId === String(chosen.id),
    "playbackGetStream mengembalikan ID yang diminta",
  );
  assert(
    typeof playback.mediaUrl === "string" &&
      (playback.mediaUrl.length > 0 || Boolean(playback.embedUrl)),
    "playbackGetStream punya mediaUrl atau embedUrl internal",
  );
  let unauthorized = false;
  try {
    await playbackGetStream(client, {
      token: "salah",
      streamId: String(chosen.id),
    });
  } catch {
    unauthorized = true;
  }
  assert(unauthorized, "playback menolak token salah");
  console.log("playback: ok", {
    streamId: playback.streamId,
    playbackMode: playback.playbackMode,
    quality: playback.quality,
  });

  console.log("SEMUA SMOKE TEST BACA LULUS");
} finally {
  client.close();
}

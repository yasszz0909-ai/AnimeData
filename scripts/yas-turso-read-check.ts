import { pathToFileURL } from "node:url";

import { createClient } from "@libsql/client";

import {
  tursoGetAnimeDetail,
  tursoGetPlaybackStream,
  tursoListCatalog,
  tursoSearchCatalog,
} from "../../yas-hub/src/lib/animehub/turso";

const dbPath = process.argv[2];
const dbUrl = dbPath ? pathToFileURL(dbPath).href : process.env.TURSO_DATABASE_URL;
if (!dbUrl) throw new Error("PASS_DB_PATH");

const token = process.env.YASHUB_PLAYBACK_TOKEN!;
if (!token) throw new Error("PASS_PLAYBACK_TOKEN");

function check(condition: unknown, label: string): void {
  if (!condition) throw new Error(`FAILED: ${label}`);
  console.log(`ok - ${label}`);
}

async function main() {
  const client = createClient({ url: dbUrl! });

  const page = await tursoListCatalog({ publicationStatus: "PLAYABLE", pageSize: 5 });
  check(page.items.length === 5, "list returns 5 items");
  check(page.items.every((item) => item.publicationStatus === "PLAYABLE"), "list items are PLAYABLE");
  check(typeof page.version === "number", "list version numeric");
  check(Boolean(page.nextCursor), "list has nextCursor");

  const page2 = await tursoListCatalog({
    publicationStatus: "PLAYABLE",
    pageSize: 5,
    cursor: page.nextCursor,
  });
  const ids1 = new Set(page.items.map((item) => item.id));
  check(page2.items.every((item) => !ids1.has(item.id)), "cursor page disjoint");

  const coming = await tursoListCatalog({ publicationStatus: "COMING_SOON", pageSize: 5 });
  check(coming.items.length === 2, "COMING_SOON has 2 items");

  const search = await tursoSearchCatalog({ text: "shy", pageSize: 10 });
  const shy = search.items.find((item) => item.slug === "shy-2nd-season");
  check(Boolean(shy), "search finds shy-2nd-season");
  console.log("shy coverage:", shy?.verifiedEpisodeCount, "/", shy?.totalEpisodes);

  const detail = await tursoGetAnimeDetail("shy-2nd-season");
  check(Boolean(detail), "detail found");
  console.log("shy episodes verified:", detail?.episodes.length);
  check(
    detail?.episodes.every((episode) => episode.streams.length <= 10),
    "detail streams capped at 10 per episode",
  );

  const streamRow = await client.execute(
    "SELECT id FROM streams WHERE stale_at IS NULL LIMIT 1",
  );
  const streamId = streamRow.rows[0]?.id ? String(streamRow.rows[0].id) : null;
  check(Boolean(streamId), "a live stream exists");
  if (streamId) {
    const stream = await tursoGetPlaybackStream({ token, streamId });
    check(Boolean(stream), "playback returns stream with token");
    check(stream?.streamId === streamId, "playback stream id matches");

    let rejected = false;
    try {
      await tursoGetPlaybackStream({ token: "wrong-token", streamId });
    } catch {
      rejected = true;
    }
    check(rejected, "playback rejects wrong token");

    const hidden = await tursoGetAnimeDetail("__not_a_real_slug__");
    check(hidden === null, "detail returns null for unknown slug");
  }

  console.log("SEMUA CEK BACA YAS-HUB LULUS");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

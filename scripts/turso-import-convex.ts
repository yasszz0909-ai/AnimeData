import { readFileSync } from "node:fs";
import { join } from "node:path";

import { createAnimeHubTursoClient } from "../src/lib/animehub/turso/client";
import { ensureTursoSchema } from "../src/lib/animehub/turso/schema";

type Row = Record<string, unknown>;
type Statement = { sql: string; args: (string | number | null)[] };

const args = process.argv.slice(2);
const exportDir = process.env.CONVEX_EXPORT_DIR ?? args.find((arg) => !arg.startsWith("--"));
const skipClear = args.includes("--no-clear");

if (!exportDir) {
  throw new Error(
    "Pemakaian: npx tsx scripts/turso-import-convex.ts <folder-export-convex> [--no-clear]",
  );
}

const now = Date.now();

function readRows(table: string): Row[] {
  const path = join(exportDir!, table, "documents.jsonl");
  return readFileSync(path, "utf8")
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Row);
}

function requiredText(value: unknown): string {
  return value == null ? "" : String(value);
}

function optionalText(value: unknown): string | null {
  return value == null ? null : String(value);
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function requiredNumber(value: unknown, fallback: number): number {
  return numberOrNull(value) ?? fallback;
}

function booleanInt(value: unknown): number {
  return value === true || value === 1 ? 1 : 0;
}

function jsonText(value: unknown, fallback: unknown): string {
  return JSON.stringify(value ?? fallback);
}

function created(row: Row): number {
  return requiredNumber(row.createdAt ?? row._creationTime, now);
}

function updated(row: Row, createdAt: number): number {
  return requiredNumber(row.updatedAt, createdAt);
}

function id(row: Row): string {
  return requiredText(row._id);
}

const client = createAnimeHubTursoClient();

async function setForeignKeys(): Promise<void> {
  try {
    await client.execute("PRAGMA foreign_keys = ON");
  } catch {
    // Turso remote connections may not expose this pragma. Referential checks
    // are repeated at the end of the import and by the collector code.
  }
}

async function clearTables(): Promise<void> {
  const tables = [
    "streams",
    "episode_sources",
    "episodes",
    "anime_sources",
    "jobs",
    "runs",
    "sync_state",
    "anime",
  ];
  for (const table of tables) {
    await client.execute(`DELETE FROM ${table}`);
  }
  await client.execute("DELETE FROM anime_fts");
  await client.execute({
    sql: "UPDATE catalog_version SET version = 0, updated_at = ? WHERE id = 1",
    args: [Date.now()],
  });
}

async function insertInBatches(
  label: string,
  statements: Statement[],
  batchSize = 100,
): Promise<void> {
  let written = 0;
  for (let index = 0; index < statements.length; index += batchSize) {
    const batch = statements.slice(index, index + batchSize);
    await client.batch(batch, "write");
    written += batch.length;
    if (written % 1000 === 0 || written === statements.length) {
      console.log(`${label}: ${written}/${statements.length}`);
    }
  }
  if (statements.length === 0) console.log(`${label}: 0`);
}

function animeStatements(rows: Row[]): Statement[] {
  return rows.map((row) => {
    const createdAt = created(row);
    return {
      sql: `INSERT INTO anime (
        id, canonical_key, slug, title, title_alt, synopsis, poster_url, year,
        type, genres, total_episodes, regular_episode_count, verified_episode_count,
        publication_status, content_policy, content_policy_reason, content_policy_at,
        source_status, first_aired_at, last_episode_at, last_verified_at,
        created_at, updated_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      args: [
        id(row),
        requiredText(row.canonicalKey),
        requiredText(row.slug),
        requiredText(row.title),
        optionalText(row.titleAlt),
        optionalText(row.synopsis),
        optionalText(row.posterUrl),
        numberOrNull(row.year),
        requiredText(row.type),
        jsonText(row.genres, []),
        numberOrNull(row.totalEpisodes),
        numberOrNull(row.regularEpisodeCount),
        numberOrNull(row.verifiedEpisodeCount),
        requiredText(row.publicationStatus),
        optionalText(row.contentPolicy),
        optionalText(row.contentPolicyReason),
        numberOrNull(row.contentPolicyAt),
        requiredText(row.sourceStatus),
        numberOrNull(row.firstAiredAt),
        numberOrNull(row.lastEpisodeAt),
        numberOrNull(row.lastVerifiedAt),
        createdAt,
        updated(row, createdAt),
      ],
    };
  });
}

function animeSourceStatements(rows: Row[]): Statement[] {
  return rows.map((row) => {
    const createdAt = created(row);
    return {
      sql: `INSERT INTO anime_sources (
        id, anime_id, source_key, source_anime_key, page_url, source_status,
        total_episodes, last_seen_at, created_at, updated_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?)`,
      args: [
        id(row),
        requiredText(row.animeId),
        requiredText(row.sourceKey),
        requiredText(row.sourceAnimeKey),
        requiredText(row.pageUrl),
        requiredText(row.sourceStatus),
        numberOrNull(row.totalEpisodes),
        requiredNumber(row.lastSeenAt, createdAt),
        createdAt,
        updated(row, createdAt),
      ],
    };
  });
}

function episodeStatements(rows: Row[]): Statement[] {
  return rows.map((row) => {
    const createdAt = created(row);
    return {
      sql: `INSERT INTO episodes (
        id, anime_id, episode_key, number, title, is_special, status,
        next_verification_at, last_error, verified_at, created_at, updated_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      args: [
        id(row),
        requiredText(row.animeId),
        requiredText(row.episodeKey),
        numberOrNull(row.number),
        optionalText(row.title),
        booleanInt(row.isSpecial),
        requiredText(row.status),
        numberOrNull(row.nextVerificationAt),
        optionalText(row.lastError),
        numberOrNull(row.verifiedAt),
        createdAt,
        updated(row, createdAt),
      ],
    };
  });
}

function episodeSourceStatements(rows: Row[]): Statement[] {
  return rows.map((row) => {
    const createdAt = created(row);
    return {
      sql: `INSERT INTO episode_sources (
        id, episode_id, anime_id, source_key, source_episode_key, page_url,
        last_seen_at, created_at, updated_at
      ) VALUES (?,?,?,?,?,?,?,?,?)`,
      args: [
        id(row),
        requiredText(row.episodeId),
        requiredText(row.animeId),
        requiredText(row.sourceKey),
        requiredText(row.sourceEpisodeKey),
        requiredText(row.pageUrl),
        requiredNumber(row.lastSeenAt, createdAt),
        createdAt,
        updated(row, createdAt),
      ],
    };
  });
}

function streamStatements(rows: Row[]): Statement[] {
  return rows.map((row) => {
    const createdAt = created(row);
    const verifiedAt = requiredNumber(row.verifiedAt, createdAt);
    return {
      sql: `INSERT INTO streams (
        id, episode_id, anime_id, source_key, quality, server, embed_url, media_url,
        media_type, playback_mode, headers, bytes_verified, verified_at, expires_at,
        stale_at, created_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      args: [
        id(row),
        requiredText(row.episodeId),
        requiredText(row.animeId),
        requiredText(row.sourceKey),
        requiredText(row.quality),
        requiredText(row.server),
        optionalText(row.embedUrl),
        requiredText(row.mediaUrl),
        requiredText(row.mediaType),
        requiredText(row.playbackMode) || "direct",
        jsonText(row.headers, {}),
        requiredNumber(row.bytesVerified, 0),
        verifiedAt,
        requiredNumber(row.expiresAt, verifiedAt),
        numberOrNull(row.staleAt),
        createdAt,
      ],
    };
  });
}

function jobStatements(rows: Row[]): Statement[] {
  return rows.map((row) => {
    const createdAt = created(row);
    return {
      sql: `INSERT INTO jobs (
        id, source_key, type, status, payload, dedupe_key, attempts, next_run_at,
        lease_owner, lease_until, last_error, created_at, updated_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      args: [
        id(row),
        requiredText(row.sourceKey),
        requiredText(row.type),
        requiredText(row.status),
        jsonText(row.payload, {}),
        requiredText(row.dedupeKey),
        requiredNumber(row.attempts, 0),
        requiredNumber(row.nextRunAt, createdAt),
        optionalText(row.leaseOwner),
        numberOrNull(row.leaseUntil),
        optionalText(row.lastError),
        createdAt,
        updated(row, createdAt),
      ],
    };
  });
}

function runStatements(rows: Row[]): Statement[] {
  return rows.map((row) => {
    const createdAt = created(row);
    return {
      sql: `INSERT INTO runs (
        id, run_key, started_at, finished_at, processed, verified, failed, summary
      ) VALUES (?,?,?,?,?,?,?,?)`,
      args: [
        id(row),
        requiredText(row.runKey),
        requiredNumber(row.startedAt, createdAt),
        numberOrNull(row.finishedAt),
        requiredNumber(row.processed, 0),
        requiredNumber(row.verified, 0),
        requiredNumber(row.failed, 0),
        row.summary === undefined ? null : JSON.stringify(row.summary),
      ],
    };
  });
}

function syncStateStatements(rows: Row[]): Statement[] {
  return rows.map((row) => {
    return {
      sql: `INSERT INTO sync_state (
        id, source_key, cursor, last_discovery_at, backoff_until, updated_at
      ) VALUES (?,?,?,?,?,?)`,
      args: [
        id(row),
        requiredText(row.sourceKey),
        optionalText(row.cursor),
        numberOrNull(row.lastDiscoveryAt),
        numberOrNull(row.backoffUntil),
        requiredNumber(row.updatedAt, now),
      ],
    };
  });
}

async function count(table: string): Promise<number> {
  const result = await client.execute(`SELECT COUNT(*) AS count FROM ${table}`);
  return Number(result.rows[0]?.count ?? 0);
}

async function main(): Promise<void> {
  console.log(`Import Convex export: ${exportDir}`);
  await setForeignKeys();
  await ensureTursoSchema(client);
  if (!skipClear) await clearTables();

  const tables: [string, (rows: Row[]) => Statement[]][] = [
    ["anime", animeStatements],
    ["animeSources", animeSourceStatements],
    ["episodes", episodeStatements],
    ["episodeSources", episodeSourceStatements],
    ["streams", streamStatements],
    ["jobs", jobStatements],
    ["runs", runStatements],
    ["syncState", syncStateStatements],
  ];

  const counts: Record<string, number> = {};
  for (const [table, toStatements] of tables) {
    const rows = readRows(table);
    const statements = toStatements(rows);
    await insertInBatches(table, statements);
    counts[table] = statements.length;
  }

  await client.execute({
    sql: "UPDATE catalog_version SET version = 1, updated_at = ? WHERE id = 1",
    args: [Date.now()],
  });

  // FTS triggers keep the index in sync. Rebuild once to guarantee every title
  // imported before the triggers existed is represented.
  await client.execute("DELETE FROM anime_fts");
  await client.execute(
    "INSERT INTO anime_fts(anime_id, title, title_alt) SELECT id, title, title_alt FROM anime",
  );

  const dbCounts = {
    anime: await count("anime"),
    anime_sources: await count("anime_sources"),
    episodes: await count("episodes"),
    episode_sources: await count("episode_sources"),
    streams: await count("streams"),
    jobs: await count("jobs"),
    runs: await count("runs"),
    sync_state: await count("sync_state"),
    anime_fts: await count("anime_fts"),
  };

  const dbKeyByExport: Record<string, keyof typeof dbCounts> = {
    anime: "anime",
    animeSources: "anime_sources",
    episodes: "episodes",
    episodeSources: "episode_sources",
    streams: "streams",
    jobs: "jobs",
    runs: "runs",
    syncState: "sync_state",
  };

  console.log("\nImport selesai:");
  console.table({ imported: counts, database: dbCounts });

  for (const [table, expected] of Object.entries(counts)) {
    const actual = dbCounts[dbKeyByExport[table]!];
    if (actual !== expected) {
      throw new Error(`Jumlah baris ${table} tidak cocok: ${actual} != ${expected}`);
    }
  }
  if (dbCounts.anime_fts !== dbCounts.anime) {
    throw new Error(
      `Jumlah FTS tidak cocok: ${dbCounts.anime_fts} != ${dbCounts.anime}`,
    );
  }

  let foreignKeyViolations: unknown[] = [];
  try {
    const result = await client.execute("PRAGMA foreign_key_check");
    foreignKeyViolations = result.rows;
  } catch {
    // Some remote connections do not expose pragmas; referential integrity is
    // additionally enforced by the collector and checked during verification.
  }
  if (foreignKeyViolations.length > 0) {
    throw new Error(
      `Ditemukan ${foreignKeyViolations.length} pelanggaran foreign key`,
    );
  }
}

main()
  .then(() => {
    client.close();
  })
  .catch((error) => {
    client.close();
    console.error(error instanceof Error ? error.message : "Impor gagal");
    process.exitCode = 1;
  });

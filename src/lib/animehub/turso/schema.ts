import type { Client } from "@libsql/client";

/**
 * Turso/libSQL schema for AnimeHub.
 *
 * Table and column names follow the Convex schema in `convex/schema.ts`.
 * Convex `_id` strings are preserved as primary keys so existing job payloads,
 * episode sources and stream references remain valid after the migration.
 */
export const TURSO_SCHEMA_VERSION = "2026-12-31-animehub-v3";

export const TURSO_SCHEMA_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS schema_migrations (
    version TEXT PRIMARY KEY,
    applied_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS anime (
    id TEXT PRIMARY KEY,
    canonical_key TEXT NOT NULL UNIQUE,
    slug TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL,
    title_alt TEXT,
    synopsis TEXT,
    poster_url TEXT,
    year INTEGER,
    type TEXT NOT NULL DEFAULT '',
    genres TEXT NOT NULL DEFAULT '[]',
    total_episodes INTEGER,
    regular_episode_count INTEGER,
    verified_episode_count INTEGER,
    publication_status TEXT NOT NULL CHECK (publication_status IN ('HIDDEN','COMING_SOON','PLAYABLE')),
    content_policy TEXT,
    content_policy_reason TEXT,
    content_policy_at INTEGER,
    source_status TEXT NOT NULL CHECK (source_status IN ('ONGOING','COMPLETED','UPCOMING')),
    first_aired_at INTEGER,
    last_episode_at INTEGER,
    last_verified_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    view_count INTEGER NOT NULL DEFAULT 0,
    last_viewed_at INTEGER
  )`,
  `CREATE INDEX IF NOT EXISTS idx_anime_publication_updated
    ON anime(publication_status, updated_at DESC, id DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_anime_source_status
    ON anime(source_status)`,
  `CREATE TABLE IF NOT EXISTS anime_sources (
    id TEXT PRIMARY KEY,
    anime_id TEXT NOT NULL REFERENCES anime(id) ON DELETE CASCADE,
    source_key TEXT NOT NULL,
    source_anime_key TEXT NOT NULL,
    page_url TEXT NOT NULL,
    source_status TEXT NOT NULL CHECK (source_status IN ('ONGOING','COMPLETED','UPCOMING')),
    total_episodes INTEGER,
    last_seen_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE (source_key, source_anime_key)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_anime_sources_anime
    ON anime_sources(anime_id)`,
  `CREATE INDEX IF NOT EXISTS idx_anime_sources_source
    ON anime_sources(source_key)`,
  `CREATE TABLE IF NOT EXISTS episodes (
    id TEXT PRIMARY KEY,
    anime_id TEXT NOT NULL REFERENCES anime(id) ON DELETE CASCADE,
    episode_key TEXT NOT NULL,
    number REAL,
    title TEXT,
    is_special INTEGER NOT NULL DEFAULT 0 CHECK (is_special IN (0,1)),
    status TEXT NOT NULL CHECK (status IN ('PENDING','VERIFIED','FAILED')),
    next_verification_at INTEGER,
    last_error TEXT,
    verified_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE (anime_id, episode_key)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_episodes_anime
    ON episodes(anime_id)`,
  `CREATE INDEX IF NOT EXISTS idx_episodes_status_next
    ON episodes(status, next_verification_at)`,
  `CREATE TABLE IF NOT EXISTS episode_sources (
    id TEXT PRIMARY KEY,
    episode_id TEXT NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
    anime_id TEXT NOT NULL REFERENCES anime(id) ON DELETE CASCADE,
    source_key TEXT NOT NULL,
    source_episode_key TEXT NOT NULL,
    page_url TEXT NOT NULL,
    last_seen_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE (source_key, source_episode_key)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_episode_sources_episode
    ON episode_sources(episode_id)`,
  `CREATE INDEX IF NOT EXISTS idx_episode_sources_source
    ON episode_sources(source_key)`,
  `CREATE TABLE IF NOT EXISTS streams (
    id TEXT PRIMARY KEY,
    episode_id TEXT NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
    anime_id TEXT NOT NULL REFERENCES anime(id) ON DELETE CASCADE,
    source_key TEXT NOT NULL,
    quality TEXT NOT NULL,
    server TEXT NOT NULL,
    embed_url TEXT,
    media_url TEXT NOT NULL DEFAULT '',
    media_type TEXT NOT NULL CHECK (media_type IN ('mp4','hls')),
    playback_mode TEXT NOT NULL DEFAULT 'direct' CHECK (playback_mode IN ('direct','embed')),
    headers TEXT NOT NULL DEFAULT '{}',
    bytes_verified INTEGER NOT NULL DEFAULT 0,
    verified_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    stale_at INTEGER,
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_streams_episode_verified
    ON streams(episode_id, verified_at DESC, id DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_streams_episode_stale
    ON streams(episode_id, stale_at)`,
  `CREATE INDEX IF NOT EXISTS idx_streams_anime
    ON streams(anime_id)`,
  `CREATE INDEX IF NOT EXISTS idx_streams_stale
    ON streams(stale_at)`,
  `CREATE TABLE IF NOT EXISTS jobs (
    id TEXT PRIMARY KEY,
    source_key TEXT NOT NULL,
    type TEXT NOT NULL CHECK (type IN ('discover','detail','verify')),
    status TEXT NOT NULL CHECK (status IN ('QUEUED','RUNNING','DONE','RETRY','FAILED')),
    payload TEXT NOT NULL DEFAULT '{}',
    dedupe_key TEXT NOT NULL UNIQUE,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_run_at INTEGER NOT NULL,
    lease_owner TEXT,
    lease_until INTEGER,
    last_error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_jobs_status_next
    ON jobs(status, next_run_at)`,
  `CREATE INDEX IF NOT EXISTS idx_jobs_status_type_next
    ON jobs(status, type, next_run_at)`,
  `CREATE INDEX IF NOT EXISTS idx_jobs_status_lease
    ON jobs(status, lease_until)`,
  `CREATE INDEX IF NOT EXISTS idx_jobs_source_status_next
    ON jobs(source_key, status, next_run_at)`,
  `CREATE INDEX IF NOT EXISTS idx_jobs_source_status_type_next
    ON jobs(source_key, status, type, next_run_at)`,
  `CREATE INDEX IF NOT EXISTS idx_jobs_source_status_lease
    ON jobs(source_key, status, lease_until)`,
  `CREATE TABLE IF NOT EXISTS runs (
    id TEXT PRIMARY KEY,
    run_key TEXT NOT NULL UNIQUE,
    started_at INTEGER NOT NULL,
    finished_at INTEGER,
    processed INTEGER NOT NULL DEFAULT 0,
    verified INTEGER NOT NULL DEFAULT 0,
    failed INTEGER NOT NULL DEFAULT 0,
    summary TEXT,
    CHECK (processed >= 0 AND verified >= 0 AND failed >= 0)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_runs_started
    ON runs(started_at DESC)`,
  `CREATE TABLE IF NOT EXISTS repair_events (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    category TEXT NOT NULL,
    action TEXT NOT NULL,
    target TEXT NOT NULL,
    detail TEXT,
    dedupe_key TEXT NOT NULL UNIQUE
  )`,
  `CREATE INDEX IF NOT EXISTS idx_repair_events_created
    ON repair_events(created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_repair_events_category
    ON repair_events(category, created_at DESC)`,
  `CREATE TABLE IF NOT EXISTS sync_state (
    id TEXT PRIMARY KEY,
    source_key TEXT NOT NULL UNIQUE,
    cursor TEXT,
    last_discovery_at INTEGER,
    backoff_until INTEGER,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS catalog_version (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    version INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `INSERT OR IGNORE INTO catalog_version (id, version, updated_at) VALUES (1, 0, 0)`,
  `CREATE TABLE IF NOT EXISTS metadata_provenance (
    anime_id TEXT NOT NULL REFERENCES anime(id) ON DELETE CASCADE,
    field TEXT NOT NULL,
    source TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (anime_id, field)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_metadata_provenance_source
    ON metadata_provenance(source, field)`,
  `CREATE VIRTUAL TABLE IF NOT EXISTS anime_fts USING fts5(
    anime_id UNINDEXED,
    title,
    title_alt,
    tokenize = 'unicode61 remove_diacritics 2'
  )`,
  `CREATE TRIGGER IF NOT EXISTS anime_fts_insert
    AFTER INSERT ON anime
  BEGIN
    INSERT INTO anime_fts(anime_id, title, title_alt)
    VALUES (new.id, new.title, new.title_alt);
  END`,
  `CREATE TRIGGER IF NOT EXISTS anime_fts_update
    AFTER UPDATE OF title, title_alt ON anime
  BEGIN
    DELETE FROM anime_fts WHERE anime_id = old.id;
    INSERT INTO anime_fts(anime_id, title, title_alt)
    VALUES (new.id, new.title, new.title_alt);
  END`,
  `CREATE TRIGGER IF NOT EXISTS anime_fts_delete
    AFTER DELETE ON anime
  BEGIN
    DELETE FROM anime_fts WHERE anime_id = old.id;
  END`,
];

/**
 * Kolom yang ditambahkan setelah tabel awal dibuat. Dijalankan idempoten
 * (cek PRAGMA table_info dulu) agar database lama ikut termigrasi.
 */
const TURSO_COLUMN_MIGRATIONS: readonly {
  table: string;
  column: string;
  definition: string;
}[] = [
  {
    table: "anime",
    column: "view_count",
    definition: "INTEGER NOT NULL DEFAULT 0",
  },
  { table: "anime", column: "last_viewed_at", definition: "INTEGER" },
  { table: "anime", column: "airing_day", definition: "INTEGER" },
  { table: "anime", column: "airing_time", definition: "TEXT" },
  { table: "anime", column: "airing_status", definition: "TEXT" },
  { table: "anime", column: "airing_episode", definition: "INTEGER" },
  { table: "anime", column: "airing_at", definition: "INTEGER" },
  { table: "anime", column: "airing_updated_at", definition: "INTEGER" },
  { table: "anime", column: "trailer_url", definition: "TEXT" },
  { table: "anime", column: "studio", definition: "TEXT" },
  { table: "anime", column: "season", definition: "TEXT" },
  {
    table: "jobs",
    column: "requeue_count",
    definition: "INTEGER NOT NULL DEFAULT 0",
  },
];

const POST_MIGRATION_STATEMENTS: readonly string[] = [
  `CREATE INDEX IF NOT EXISTS idx_anime_popularity
    ON anime(publication_status, view_count DESC, updated_at DESC, id DESC)`,
];

export async function ensureTursoSchema(client: Client): Promise<void> {
  for (const statement of TURSO_SCHEMA_STATEMENTS) {
    await client.execute(statement);
  }

  for (const migration of TURSO_COLUMN_MIGRATIONS) {
    const info = await client.execute(`PRAGMA table_info(${migration.table})`);
    const exists = info.rows.some(
      (row) => String(row.name) === migration.column,
    );
    if (!exists) {
      await client.execute(
        `ALTER TABLE ${migration.table} ADD COLUMN ${migration.column} ${migration.definition}`,
      );
    }
  }

  for (const statement of POST_MIGRATION_STATEMENTS) {
    await client.execute(statement);
  }

  await client.execute({
    sql: `INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (?, ?)`,
    args: [TURSO_SCHEMA_VERSION, Date.now()],
  });
}

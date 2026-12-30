/**
 * Salin seluruh isi database Turso ke file SQLite lokal (libSQL `file:`).
 *
 * Tujuan: pembacaan baris Turso (kuota gratis) tidak lagi membatasi worker.
 * Sumber dibaca sekali; setelah itu worker memakai file lokal di folder
 * AnimeData. Snapshot untuk Yas-Hub tetap diekspor dari database lokal.
 *
 * Usage:
 *   TURSO_DATABASE_URL=libsql://... TURSO_AUTH_TOKEN=... \
 *   LOCAL_DATABASE_URL=file:C:/path/AnimeData/data/animehub.sqlite \
 *   npx tsx scripts/migrate-to-local.ts
 */
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";

import { createClient, type Client, type InValue } from "@libsql/client";

import { ensureTursoSchema } from "../src/lib/animehub/turso/schema";

const TABLES = [
  "anime",
  "anime_sources",
  "episodes",
  "episode_sources",
  "streams",
  "jobs",
  "runs",
  "repair_events",
  "sync_state",
  "catalog_version",
  "schema_migrations",
] as const;

const BATCH = 500;

function readArg(name: string): string | null {
  const index = process.argv.indexOf(`--${name}`);
  if (index === -1) return null;
  return process.argv[index + 1] ?? null;
}

async function withRetry<T>(label: string, fn: () => Promise<T>, tries = 4): Promise<T> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= tries; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      console.error(`${label}: gagal (${attempt}/${tries}): ${(error as Error).message}`);
      if (attempt < tries) {
        await new Promise((resolve) => setTimeout(resolve, 1500 * attempt));
      }
    }
  }
  throw lastError;
}

function requireEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Environment ${name} belum diset`);
  return value;
}

async function columnsOf(client: Client, table: string): Promise<string[]> {
  const info = await client.execute(`PRAGMA table_info(${table})`);
  return info.rows.map((row) => String(row.name));
}

async function copyTable(source: Client, target: Client, table: string) {
  const columns = await columnsOf(source, table);
  const targetColumns = new Set(await columnsOf(target, table));
  const usable = columns.filter((name) => targetColumns.has(name));
  if (usable.length === 0) {
    console.log(`${table}: dilewati (tidak ada kolom cocok)`);
    return;
  }

  let lastRowId = 0;
  let total = 0;
  const columnList = usable.map((name) => `"${name}"`).join(", ");
  const placeholders = usable.map(() => "?").join(", ");

  for (;;) {
    const page = await withRetry(`baca ${table}`, () =>
      source.execute({
        sql: `SELECT rowid AS __rid, ${columnList} FROM ${table}
              WHERE rowid > ? ORDER BY rowid ASC LIMIT ?`,
        args: [lastRowId, BATCH],
      }),
    );
    if (page.rows.length === 0) break;

    const statements = page.rows.map((row) => ({
      sql: `INSERT OR REPLACE INTO ${table} (${columnList}) VALUES (${placeholders})`,
      args: usable.map(
        (name) => ((row as Record<string, unknown>)[name] ?? null) as InValue,
      ),
    }));
    await target.batch(statements, "write");

    total += page.rows.length;
    lastRowId = Number((page.rows[page.rows.length - 1] as Record<string, unknown>).__rid);
    process.stdout.write(`\r${table}: ${total} baris`);
  }
  console.log(`\r${table}: ${total} baris`);
}

async function main() {
  const sourceUrl = requireEnv("TURSO_DATABASE_URL");
  const authToken = process.env.TURSO_AUTH_TOKEN?.trim() || undefined;
  const localUrl = requireEnv("LOCAL_DATABASE_URL");

  if (!localUrl.startsWith("file:")) {
    throw new Error("LOCAL_DATABASE_URL harus berupa URL file:, contoh file:C:/path/animehub.sqlite");
  }
  if (localUrl.startsWith("file:")) {
    const path = localUrl.replace(/^file:(\/\/\/)?/, "").replace(/^file:(\/\/)?/, "");
    await mkdir(dirname(path), { recursive: true });
  }

  const source = createClient({ url: sourceUrl, authToken });
  const target = createClient({ url: localUrl });

  console.log("Menyiapkan skema di database lokal...");
  await ensureTursoSchema(target);

  const only = readArg("tables");
  const tables = only
    ? only.split(",").map((name) => name.trim()).filter(Boolean)
    : [...TABLES];
  for (const table of tables) {
    await copyTable(source, target, table);
  }

  console.log("Selesai. Database lokal siap dipakai.");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

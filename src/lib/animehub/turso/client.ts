import { createClient, type Client } from "@libsql/client";

export interface TursoConfig {
  url: string;
  authToken?: string;
}

export function getTursoConfig(): TursoConfig {
  const url =
    process.env.TURSO_DATABASE_URL?.trim() ||
    process.env.ANIMEHUB_TURSO_URL?.trim();
  if (!url) {
    throw new Error(
      "TURSO_DATABASE_URL belum diatur. Gunakan URL libsql:// dari Turso atau file: untuk pengujian lokal.",
    );
  }

  const authToken =
    process.env.TURSO_AUTH_TOKEN?.trim() ||
    process.env.ANIMEHUB_TURSO_AUTH_TOKEN?.trim() ||
    undefined;

  return { url, authToken };
}

function poolConcurrency(): number {
  const raw = Number(process.env.ANIMEHUB_DB_CONCURRENCY ?? 40);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 40;
}

export function createAnimeHubTursoClient(): Client {
  const config = getTursoConfig();
  return createClient({
    url: config.url,
    authToken: config.authToken,
    concurrency: poolConcurrency(),
  });
}

export function createTursoReadClient(): Client {
  const config = getTursoConfig();
  return createClient({
    url: config.url,
    authToken: config.authToken,
    concurrency: poolConcurrency(),
  });
}

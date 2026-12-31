/**
 * Pemeriksa integritas SQLite sebelum database disimpan ke branch db-backup.
 *
 * Bila indeks rusak (mis. karena proses terputus saat menulis), REINDEX +
 * VACUUM memulihkan database sebelum diunggah. Dijalankan oleh workflow
 * collect-db dan auto-repair.
 *
 * Env: TURSO_DATABASE_URL / ANIMEHUB_DATABASE (sama seperti script lain).
 */
import { createAnimeHubTursoClient } from "../src/lib/animehub/turso/client";

function messages(rows: Record<string, unknown>[]): string[] {
  return rows.map((row) => String(Object.values(row)[0] ?? "")).filter(Boolean);
}

async function main() {
  const client = createAnimeHubTursoClient();
  try {
    const check = await client.execute("PRAGMA integrity_check");
    const first = messages(check.rows as Record<string, unknown>[]);
    if (first.length === 1 && first[0].toLowerCase() === "ok") {
      console.log("SQLite integrity: ok");
      return;
    }

    console.log("SQLite integrity bermasalah:", first.slice(0, 5).join(" | "));
    try {
      await client.execute("REINDEX");
      await client.execute("VACUUM");
      console.log("REINDEX + VACUUM selesai");
    } catch (error) {
      console.error(
        "Perbaikan indeks gagal:",
        error instanceof Error ? error.message : String(error),
      );
    }

    const recheck = await client.execute("PRAGMA integrity_check");
    const second = messages(recheck.rows as Record<string, unknown>[]);
    if (second.length === 1 && second[0].toLowerCase() === "ok") {
      console.log("SQLite integrity setelah perbaikan: ok");
    } else {
      console.error("SQLite masih bermasalah:", second.slice(0, 5).join(" | "));
      process.exitCode = 1;
    }
  } finally {
    client.close();
  }
}

await main();

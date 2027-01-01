/**
 * Penjaga integritas database SQLite AnimeData.
 *
 * Dipakai workflow GitHub supaya database rusak (SQLITE_CORRUPT) tidak pernah
 * dipakai untuk bekerja dan tidak pernah menimpa backup yang sehat.
 *
 * Usage:
 *   npx tsx scripts/db-guard.ts check <file>
 *   npx tsx scripts/db-guard.ts snapshot <sumber> <tujuan>
 *
 * Exit code 0 = sehat / snapshot berhasil, 1 = rusak / gagal.
 */
import { existsSync, statSync, unlinkSync } from "node:fs";
import { resolve } from "node:path";
import { createClient } from "@libsql/client";

type Hasil = { ok: boolean; messages: string[] };

function fileUrl(file: string): string {
  return `file:${resolve(file)}`;
}

function pesan(rows: unknown[]): string[] {
  return rows
    .map((row) => {
      const record = row as Record<string, unknown>;
      return String(Object.values(record)[0] ?? "");
    })
    .filter(Boolean);
}

async function periksa(file: string): Promise<Hasil> {
  if (!existsSync(file)) return { ok: false, messages: [`berkas tidak ada: ${file}`] };
  const client = createClient({ url: fileUrl(file) });
  try {
    // Wajib integrity_check penuh: quick_check tidak memeriksa konsistensi
    // indeks, padahal kerusakan indeks (SQLITE_CORRUPT_INDEX 779) tetap
    // membuat UPDATE gagal.
    const penuh = await client.execute("PRAGMA integrity_check(20)");
    const detail = pesan(penuh.rows as unknown[]);
    const ok = detail.length === 1 && detail[0].toLowerCase() === "ok";
    return { ok, messages: detail.length > 0 ? detail : ["tanpa keluaran"] };
  } catch (error) {
    return { ok: false, messages: [error instanceof Error ? error.message : String(error)] };
  } finally {
    client.close();
  }
}

async function snapshot(sumber: string, tujuan: string): Promise<Hasil> {
  const asal = await periksa(sumber);
  if (!asal.ok) return asal;
  if (existsSync(tujuan)) unlinkSync(tujuan);
  const client = createClient({ url: fileUrl(sumber) });
  try {
    await client.execute(`VACUUM INTO '${resolve(tujuan).replace(/'/g, "''")}'`);
  } catch (error) {
    return { ok: false, messages: [error instanceof Error ? error.message : String(error)] };
  } finally {
    client.close();
  }
  if (!existsSync(tujuan) || statSync(tujuan).size === 0) {
    return { ok: false, messages: ["snapshot kosong"] };
  }
  const hasil = await periksa(tujuan);
  if (hasil.ok && existsSync(tujuan)) {
    return { ok: true, messages: ["snapshot ok"] };
  }
  return hasil;
}

const mode = process.argv[2] ?? "";
try {
  if (mode === "check") {
    const target = process.argv[3] ?? "data/animehub.sqlite";
    const hasil = await periksa(target);
    console.log(JSON.stringify({ mode, target, ...hasil }));
    process.exit(hasil.ok ? 0 : 1);
  }
  if (mode === "snapshot") {
    const sumber = process.argv[3] ?? "data/animehub.sqlite";
    const tujuan = process.argv[4] ?? "data/backup.sqlite";
    const hasil = await snapshot(sumber, tujuan);
    console.log(JSON.stringify({ mode, sumber, tujuan, ...hasil }));
    process.exit(hasil.ok ? 0 : 1);
  }
  console.error("mode tidak dikenal: pakai 'check <file>' atau 'snapshot <src> <dst>'");
  process.exit(2);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}

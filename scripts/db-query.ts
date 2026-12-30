/**
 * Jalankan satu query SQL ke Turso lalu cetak hasilnya sebagai JSON.
 * Pemakaian: npx tsx scripts/db-query.ts "SELECT ..."
 */
import { createAnimeHubTursoClient } from "../src/lib/animehub/turso/client";

const sql = process.argv.slice(2).join(" ").trim();
if (!sql) {
  console.error("SQL wajib diisi");
  process.exit(1);
}

const client = createAnimeHubTursoClient();
const result = await client.execute(sql);
console.log(JSON.stringify(result.rows, null, 2));
client.close();

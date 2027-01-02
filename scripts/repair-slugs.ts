/**
 * Perbaiki slug yang basi.
 *
 * `slug` dibekukan saat anime pertama dibuat. Setelah judulnya diperbaiki
 * (metadata/alias), URL lama tetap memakai slug lama sehingga tampak 404 dan
 * beranda tidak cocok dengan judul. Skrip ini menghitung ulang slug dari judul
 * ternormalisasi dan hanya memperbarui bila slug baru belum dipakai anime lain.
 *
 * Env: SLUG_REPAIR_LIMIT (default 500)
 */
import { asciiSlug } from "../src/lib/animehub/text";
import { createAnimeHubTursoClient } from "../src/lib/animehub/turso/client";

const client = createAnimeHubTursoClient();
const limit = Math.max(1, Number(process.env.SLUG_REPAIR_LIMIT ?? 500));
const now = Date.now();

const rows = (
  await client.execute({ sql: "SELECT id, slug, title FROM anime" })
).rows;
const used = new Set(rows.map((row) => String(row.slug ?? "")));

let changed = 0;
let conflict = 0;
const samples: string[] = [];

for (const row of rows) {
  if (changed >= limit) break;
  const id = String(row.id);
  const slug = String(row.slug ?? "");
  const title = String(row.title ?? "");
  const candidate = asciiSlug(title);
  if (!candidate || candidate === slug) continue;
  if (used.has(candidate)) {
    conflict += 1;
    continue;
  }
  await client.execute({
    sql: "UPDATE anime SET slug = ?, updated_at = ? WHERE id = ?",
    args: [candidate, now, id],
  });
  used.delete(slug);
  used.add(candidate);
  changed += 1;
  if (samples.length < 8) samples.push(`${slug} -> ${candidate}`);
}

console.log(
  JSON.stringify({
    total: rows.length,
    changed,
    conflict,
    samples,
  }),
);
client.close();

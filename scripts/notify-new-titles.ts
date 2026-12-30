/**
 * Kirim pengumuman otomatis ke Yas-Hub saat ada judul anime baru yang
 * berstatus PLAYABLE dalam jendela waktu tertentu.
 *
 * Usage:
 *   npx tsx scripts/notify-new-titles.ts
 *   npx tsx scripts/notify-new-titles.ts --dry-run
 *
 * Env:
 *   YAS_HUB_URL (default https://yas-hub-two.vercel.app)
 *   AUTOMATION_WEBHOOK_SECRET (wajib; tanpa ini skrip keluar 0 tanpa mengirim)
 *   NOTIFY_WINDOW_HOURS (default 24)
 *   NOTIFY_LIMIT (default 5)
 */
import { createAnimeHubTursoClient } from "../src/lib/animehub/turso/client";

const DRY_RUN = process.argv.includes("--dry-run");
const windowHours = Math.max(1, Number(process.env.NOTIFY_WINDOW_HOURS ?? 24));
const limit = Math.max(1, Math.min(20, Number(process.env.NOTIFY_LIMIT ?? 5)));

interface TitleRow {
  slug: string;
  title: string;
  year: number | null;
  type: string | null;
}

async function main() {
  const secret = (process.env.AUTOMATION_WEBHOOK_SECRET ?? "").trim();
  const baseUrl = (process.env.YAS_HUB_URL ?? "https://yas-hub-two.vercel.app").replace(/\/+$/, "");

  if (!secret) {
    console.log("AUTOMATION_WEBHOOK_SECRET belum diset — notifikasi dilewati.");
    return;
  }

  const client = createAnimeHubTursoClient();
  let titles: TitleRow[] = [];
  try {
    const since = Date.now() - windowHours * 3600 * 1000;
    const result = await client.execute({
      sql: `SELECT slug, title, year, type FROM anime
            WHERE publication_status = 'PLAYABLE' AND created_at >= ?
            ORDER BY created_at DESC LIMIT ?`,
      args: [since, limit],
    });
    titles = result.rows.map((row) => ({
      slug: String(row.slug),
      title: String(row.title),
      year: row.year === null || row.year === undefined ? null : Number(row.year),
      type: row.type ? String(row.type) : null,
    }));
  } finally {
    client.close();
  }

  if (titles.length === 0) {
    console.log(`Tidak ada judul baru dalam ${windowHours} jam terakhir.`);
    return;
  }

  const single = titles.length === 1;
  const first = titles[0];
  const meta = [first.type, first.year].filter(Boolean).join(" · ");

  const title = single
    ? `Judul baru siap ditonton: ${first.title}`
    : `${titles.length} judul anime baru siap ditonton`;

  const content = [
    single
      ? `Judul baru sudah tersedia di AnimeHub${meta ? ` (${meta})` : ""}.`
      : "Judul berikut baru ditambahkan ke AnimeHub:",
    ...titles.map((item) => {
      const itemMeta = [item.type, item.year].filter(Boolean).join(" · ");
      return `• ${item.title}${itemMeta ? ` (${itemMeta})` : ""}`;
    }),
  ].join("\n");

  const payload = {
    title,
    content,
    severity: "info",
    category: "update",
    targetApp: "anime-hub",
    ctaLabel: single ? "Tonton sekarang" : "Buka AnimeHub",
    ctaUrl: single ? `/apps/anime-hub/watch/${first.slug}` : "/apps/anime-hub",
  };

  if (DRY_RUN) {
    console.log(JSON.stringify(payload, null, 2));
    return;
  }

  const response = await fetch(`${baseUrl}/api/automation/announcements`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-automation-secret": secret,
    },
    body: JSON.stringify(payload),
  });

  const text = await response.text();
  if (!response.ok) {
    console.error(`Gagal mengirim pengumuman (${response.status}): ${text.slice(0, 300)}`);
    process.exitCode = 1;
    return;
  }
  console.log(`Pengumuman terkirim: ${text.slice(0, 300)}`);
}

void main().catch((error) => {
  console.error(error);
  process.exit(1);
});

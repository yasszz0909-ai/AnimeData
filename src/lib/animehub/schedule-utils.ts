/**
 * Utilitas jadwal rilis yang murni (tanpa I/O) supaya bisa diuji unit.
 *
 * Konvensi hari: 0 = Senin .. 6 = Minggu, waktu dalam WIB (UTC+7).
 */

export const SCHEDULE_DAY_NAMES = [
  "Senin",
  "Selasa",
  "Rabu",
  "Kamis",
  "Jumat",
  "Sabtu",
  "Minggu",
];

export const WIB_OFFSET_SECONDS = 7 * 3600;

/**
 * Bentuk pencarian judul: huruf kecil, tanpa diakritik & tanda baca.
 *
 * Judul non-latin (mis. Jepang) yang setelah dibersihkan hanya menyisakan
 * angka — "第2クール" -> "2" — WAJIB dianggap kosong. Kalau tidak, kunci "2"
 * bisa cocok dengan anime lain yang kebetulan bersufiks "2".
 */
export function titleKey(value: string): string {
  const key = value
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\bsub\s*indo\b/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return /[a-z]/.test(key) ? key : "";
}

/** Ubah epoch detik (UTC) menjadi hari + jam tayang WIB. */
export function wibParts(epochSeconds: number): { day: number; time: string } {
  const date = new Date((epochSeconds + WIB_OFFSET_SECONDS) * 1000);
  const weekday = date.getUTCDay(); // 0=Minggu .. 6=Sabtu
  const day = (weekday + 6) % 7; // 0=Senin .. 6=Minggu
  const time = `${String(date.getUTCHours()).padStart(2, "0")}:${String(date.getUTCMinutes()).padStart(2, "0")}`;
  return { day, time };
}

/** Normalkan "7:5" / "07:05" menjadi "07:05"; null bila tidak valid. */
export function normalizeAiringTime(value: string | null | undefined): string | null {
  if (!value) return null;
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) return null;
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

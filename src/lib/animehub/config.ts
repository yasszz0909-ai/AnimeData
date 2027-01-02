const sourceMinDelayEnv = Number(process.env.SOURCE_MIN_DELAY_MS ?? "");
// Jeda minimum yang sah: 100ms. Nilai runtime (mis. 250ms) sebelumnya jatuh
// ke 1600ms karena ambang 400, sehingga worker 4x lebih lambat dari yang
// diminta konfigurasi.
export const SOURCE_MIN_DELAY_MS =
  Number.isFinite(sourceMinDelayEnv) && sourceMinDelayEnv >= 100
    ? sourceMinDelayEnv
    : 1600;
export const TICK_BUDGET_MS = 240_000;
export const TICK_LEASE_MS = 300_000;
export const VERIFICATION_TIMEOUT_MS = 240_000;
export const STREAM_URL_TTL_MS = 45 * 60 * 1000;
export const CATALOG_PAGE_SIZE = 24;
export const MAX_CATALOG_PAGE_SIZE = 48;

function envUrl(name: string, fallback: string): string {
  return (process.env[name] ?? "").trim().replace(/\/+$/, "") || fallback;
}

export const OTAKUDESU_BASE_URL = envUrl(
  "OTAKUDESU_BASE_URL",
  "https://otakudesu.or.at",
);
export const OTAKUDESU_ALLOWED_IMAGE_HOSTS = new Set([
  new URL(OTAKUDESU_BASE_URL).host,
  "otakudesu.host",
  "cdn.otakudesu.host",
  "otakudesu.fit",
  "cdn.otakudesu.fit",
  "otakudesu.or.at",
  "cdn.otakudesu.or.at",
]);

export const OPLOVERZ_SITE_URL = envUrl("OPLOVERZ_SITE_URL", "https://oploverz.xin");
export const OPLOVERZ_API_URL = envUrl(
  "OPLOVERZ_API_URL",
  "https://backapi.oploverz.ac",
);
export const SAMEHADAKU_BASE_URL = envUrl(
  "SAMEHADAKU_BASE_URL",
  "https://samehadaku.li",
);
export const KURONIME_BASE_URL = envUrl("KURONIME_BASE_URL", "https://kuronime.sbs");
export const KURAMANIME_BASE_URL = envUrl(
  "KURAMANIME_BASE_URL",
  "https://v20.kuramanime.ing",
);

export const ANIMEINDO_BASE_URL = envUrl("ANIMEINDO_BASE_URL", "https://anime-indo.lol");

export const SOURCE_BASE_URLS: Record<string, string> = {
  otakudesu: OTAKUDESU_BASE_URL,
  samehadaku: SAMEHADAKU_BASE_URL,
  oploverz: OPLOVERZ_SITE_URL,
  kuramanime: KURAMANIME_BASE_URL,
  kuronime: KURONIME_BASE_URL,
  animeindo: ANIMEINDO_BASE_URL,
};

/**
 * Domain sumber sering berganti (mis. otakudesu.host -> otakudesu.fit).
 * URL lama yang tersimpan di database harus ditulis ulang ke host aktif
 * supaya detail/verify tidak gagal 403/404 hanya karena domain mati.
 */
export function canonicalSourceUrl(sourceKey: string, rawUrl: string): string {
  const base = SOURCE_BASE_URLS[sourceKey];
  if (!base) return rawUrl;
  try {
    const url = new URL(rawUrl);
    const baseUrl = new URL(base);
    if (url.hostname === baseUrl.hostname) return rawUrl;
    // Brand = label kedua-dari-belakang (otakudesu.fit -> otakudesu,
    // v21.kuramanime.bet -> kuramanime), bukan label pertama setelah subdomain.
    const labels = baseUrl.hostname.split(".");
    const brand = labels.length >= 2 ? labels[labels.length - 2] : "";
    if (!brand || !url.hostname.includes(brand)) return rawUrl;
    url.protocol = baseUrl.protocol;
    url.hostname = baseUrl.hostname;
    url.port = baseUrl.port;
    return url.toString();
  } catch {
    return rawUrl;
  }
}

export const SOURCE_OK_AFTER_MS = 24 * 60 * 60 * 1000;

export const SOURCE_OK_AFTER_COMPLETED_MS = 7 * 24 * 60 * 60 * 1000;
export const DETAIL_REFRESH_MS = 24 * 60 * 60 * 1000;
export const DETAIL_RETRY_MS = 15 * 60 * 1000;

export const PUBLIC_PAGE_REVALIDATE_SECONDS = 60;

import { ProxyAgent } from "undici";

/**
 * Rotasi proxy untuk egress yang diblokir Cloudflare (sumber anime menolak
 * IP datacenter). Daftar proxy diisi lewat ANIMEHUB_PROXY_LIST, dipisah koma.
 *
 * Kesehatan dicatat per (sumber, proxy) supaya proxy yang diblokir satu sumber
 * tidak dipakai terus-menerus untuk sumber tersebut.
 */
const proxies = (process.env.ANIMEHUB_PROXY_LIST ?? "")
  .split(/[,\s]+/)
  .map((value) => value.trim())
  .filter(Boolean);

const agents = new Map<string, ProxyAgent>();
const health = new Map<string, number>();
const activeBySource = new Map<string, string>();
let cursor = 0;

/** Batas kegagalan sebelum proxy dianggap sakit untuk satu sumber. */
const UNHEALTHY_THRESHOLD = 3;

function proxyUrl(proxy: string): string {
  return /^https?:\/\//.test(proxy) ? proxy : `http://${proxy}`;
}

function healthKey(sourceKey: string, proxy: string): string {
  return `${sourceKey}|${proxy}`;
}

function useProxy(sourceKey: string, proxy: string): string {
  const url = proxyUrl(proxy);
  let agent = agents.get(url);
  if (!agent) {
    agent = new ProxyAgent(url);
    agents.set(url, agent);
  }
  activeBySource.set(sourceKey, proxy);
  return proxy;
}

/**
 * Dispatcher proxy untuk satu permintaan. Penting: jangan pakai
 * setGlobalDispatcher — dispatcher global membuat semua sumber (termasuk yang
 * bisa diakses langsung) ikut lewat proxy yang sama, dan rotasi satu sumber
 * mengubah jalur permintaan sumber lain yang sedang berjalan.
 */
export function proxyDispatcherFor(sourceKey: string): ProxyAgent | null {
  if (proxies.length === 0) return null;
  // Utamakan proxy yang sedang aktif untuk sumber ini. Sesi sumber (cookie,
  // token CSRF, clearance Cloudflare) terikat ke IP keluar; mengganti proxy
  // pada tiap permintaan membuat rangkaian verifikasi selalu ditolak.
  const active = activeBySource.get(sourceKey);
  if (active) {
    const healthValue = health.get(healthKey(sourceKey, active)) ?? 0;
    const agent = agents.get(proxyUrl(active));
    if (agent && healthValue < UNHEALTHY_THRESHOLD) {
      return agent;
    }
  }
  const proxy = selectProxy(sourceKey, false);
  if (!proxy) return null;
  return agents.get(proxyUrl(proxy)) ?? null;
}

function selectProxy(sourceKey: string, skipActive: boolean): string | null {
  if (proxies.length === 0) return null;
  const active = activeBySource.get(sourceKey);

  for (let i = 0; i < proxies.length; i += 1) {
    const candidate = proxies[cursor % proxies.length];
    cursor = (cursor + 1) % proxies.length;
    if (skipActive && candidate === active && proxies.length > 1) continue;
    if ((health.get(healthKey(sourceKey, candidate)) ?? 0) >= UNHEALTHY_THRESHOLD) continue;
    return useProxy(sourceKey, candidate);
  }

  // Semua proxy tercatat sakit untuk sumber ini: bersihkan catatan lalu coba
  // lagi dari awal supaya sumber tetap punya jalan keluar.
  for (const proxy of proxies) health.delete(healthKey(sourceKey, proxy));
  return useProxy(sourceKey, proxies[cursor % proxies.length]);
}

export function hasProxyPool(): boolean {
  return proxies.length > 0;
}

/**
 * Pakai proxy berikutnya untuk permintaan selanjutnya.
 * @param sourceKey sumber yang meminta (mis. "kuramanime").
 * @param skipActive true saat retry: jangan pakai proxy yang baru gagal.
 */
export function rotateProxy(
  sourceKey = "default",
  skipActive = false
): string | null {
  return selectProxy(sourceKey, skipActive);
}

/** Catat hasil permintaan untuk menilai kesehatan proxy pada sumber itu. */
export function reportProxyResult(sourceKey: string, ok: boolean): void {
  const proxy = activeBySource.get(sourceKey);
  if (!proxy) return;
  const key = healthKey(sourceKey, proxy);
  const current = health.get(key) ?? 0;
  health.set(key, ok ? Math.max(0, current - 1) : Math.min(10, current + 1));
}

export function startProxyRotation(intervalMs = Number(process.env.ANIMEHUB_PROXY_ROTATE_MS ?? 60_000)): void {
  if (proxies.length === 0) return;
  selectProxy("default", false);
  const timer = setInterval(() => selectProxy("default", false), Math.max(5_000, intervalMs));
  timer.unref?.();
}

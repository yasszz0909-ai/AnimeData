import { ProxyAgent, setGlobalDispatcher } from "undici";

/**
 * Rotasi proxy untuk egress yang diblokir Cloudflare (sumber anime menolak
 * IP datacenter). Daftar proxy diisi lewat ANIMEHUB_PROXY_LIST, dipisah koma.
 */
const proxies = (process.env.ANIMEHUB_PROXY_LIST ?? "")
  .split(/[,\s]+/)
  .map((value) => value.trim())
  .filter(Boolean);

const agents = new Map<string, ProxyAgent>();
let cursor = 0;

function selectProxy(): string | null {
  if (proxies.length === 0) return null;
  const proxy = proxies[cursor % proxies.length];
  cursor = (cursor + 1) % proxies.length;
  const url = /^https?:\/\//.test(proxy) ? proxy : `http://${proxy}`;
  let agent = agents.get(url);
  if (!agent) {
    agent = new ProxyAgent(url);
    agents.set(url, agent);
  }
  setGlobalDispatcher(agent);
  return proxy;
}

export function hasProxyPool(): boolean {
  return proxies.length > 0;
}

/** Pakai proxy berikutnya untuk permintaan selanjutnya. */
export function rotateProxy(): string | null {
  return selectProxy();
}

export function startProxyRotation(intervalMs = Number(process.env.ANIMEHUB_PROXY_ROTATE_MS ?? 60_000)): void {
  if (proxies.length === 0) return;
  selectProxy();
  const timer = setInterval(() => selectProxy(), Math.max(5_000, intervalMs));
  timer.unref?.();
}

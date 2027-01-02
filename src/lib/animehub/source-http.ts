import { canonicalSourceUrl, SOURCE_MIN_DELAY_MS } from "./config";
import { hasProxyPool, proxyDispatcherFor, reportProxyResult, rotateProxy } from "./proxy";

export class SourceRequestError extends Error {
  status: number | null;
  retryAfterMs: number | null;
  url: string;

  constructor(message: string, url: string, status: number | null = null, retryAfterMs: number | null = null) {
    super(message);
    this.name = "SourceRequestError";
    this.url = url;
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

/** The source was reachable, but no candidate stream could be proven playable. */
export class NoPlayableStreamError extends SourceRequestError {
  constructor(message: string, url: string) {
    super(message, url);
    this.name = "NoPlayableStreamError";
  }
}

/**
 * Cloudflare menyajikan halaman tantangan dengan status 200.
 * Hanya penanda tantangan yang khas (judul "Just a moment", token cf_chl,
 * halaman "Attention Required") — situs normal juga memuat skrip
 * "challenge-platform", jadi itu tidak boleh dianggap tantangan.
 */
function isCloudflareChallenge(html: string): boolean {
  if (html.length > 60_000) return false;
  return (
    /<title>[^<]*just a moment[^<]*<\/title>/i.test(html) ||
    /__cf_chl_(?:tok|rt|t)\b/i.test(html) ||
    /cf-browser-verification/i.test(html) ||
    /Attention Required! \| Cloudflare/i.test(html)
  );
}

function retryAfterMs(value: string | null): number | null {
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const date = Date.parse(value);
  if (!Number.isNaN(date)) return Math.max(0, date - Date.now());
  return null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Host mirror translate.goog untuk sebuah host sumber (mis. kuramanime.bet). */
function mirrorHostFor(hostname: string): string {
  return `${hostname.replace(/-/g, "--").replace(/\./g, "-")}.translate.goog`;
}

/**
 * Cadangan terakhir untuk sumber yang diblokir Cloudflare: ambil halaman lewat
 * mirror `translate.goog` (GET saja). Mengembalikan null bila tidak berlaku.
 */
function mirrorFor(url: string): { url: string; hostname: string; mirrorHost: string } | null {
  // translate.goog sudah tidak melayani mirror (404 pada 2 Jan 2027), jadi
  // nonaktif secara bawaan; percobaan ulang memakai rotasi proxy.
  if (process.env.SOURCE_MIRROR !== "1") return null;
  try {
    const parsed = new URL(url);
    if (parsed.hostname.endsWith(".translate.goog")) return null;
    if (!/^[a-z0-9.-]+$/i.test(parsed.hostname)) return null;
    const mirrorHost = mirrorHostFor(parsed.hostname);
    const search = parsed.search ? `${parsed.search}&` : "?";
    return {
      url: `https://${mirrorHost}${parsed.pathname}${search}_x_tr_sl=auto&_x_tr_tl=en&_x_tr_hl=en`,
      hostname: parsed.hostname,
      mirrorHost,
    };
  } catch {
    return null;
  }
}

/**
 * Kembalikan URL yang ditulis ulang oleh mirror ke host aslinya, supaya
 * parser sumber tetap menemukan tautan yang benar.
 */
function restoreMirroredUrls(text: string, hostname: string, mirrorHost: string): string {
  const escaped = mirrorHost.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return text
    .replace(new RegExp(`https?://${escaped}`, "g"), `https://${hostname}`)
    .replace(new RegExp(`https?:\\\\/\\\\/${escaped}`, "g"), `https:\\/\\/${hostname}`)
    .replace(/[?&](?:amp;)?_x_tr_(?:sl|tl|hl|pto|hist)=[^"'\s<>]*/g, "")
    .replace(/\\\\u0026(?:_x_tr_)?/g, "&");
}

function hostnameOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

export class SourceHttpClient {
  private readonly baseDelayMs: number;
  private minDelayMs: number;
  private readonly lanes: Promise<unknown>[];
  private readonly sourceKey: string;
  private nextLane = 0;
  private cookies = new Map<string, string>();

  constructor(
    minDelayMs = SOURCE_MIN_DELAY_MS,
    lanes = Number(process.env.SOURCE_CONCURRENCY ?? 1),
    sourceKey = "default"
  ) {
    this.baseDelayMs = minDelayMs;
    this.minDelayMs = minDelayMs;
    this.sourceKey = sourceKey;
    const count =
      Number.isFinite(lanes) && lanes > 0 ? Math.min(8, Math.floor(lanes)) : 1;
    this.lanes = Array.from({ length: count }, () => Promise.resolve());
  }

  /** Seed a session cookie the source expects before its first request. */
  setCookie(name: string, value: string): void {
    this.cookies.set(name, value);
  }

  private addCookies(response: Response): void {
    const headers = response.headers as unknown as { getSetCookie?: () => string[] };
    for (const cookie of headers.getSetCookie?.() ?? []) {
      const [pair] = cookie.split(";");
      const separator = pair.indexOf("=");
      if (separator > 0) {
        this.cookies.set(pair.slice(0, separator).trim(), pair.slice(separator + 1).trim());
      }
    }
  }

  private cookieHeader(): string | null {
    if (this.cookies.size === 0) return null;
    return Array.from(this.cookies.entries())
      .map(([name, value]) => `${name}=${value}`)
      .join("; ");
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const lane = this.nextLane;
    this.nextLane = (this.nextLane + 1) % this.lanes.length;
    const run = this.lanes[lane].then(task, task);
    this.lanes[lane] = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  private async requestTextInternal(
    url: string,
    init: RequestInit = {},
    options: { maxAttempts?: number; timeoutMs?: number; allowEmpty?: boolean } = {},
    useSession = false
  ): Promise<string> {
    const maxAttempts = options.maxAttempts ?? (hasProxyPool() ? 4 : 3);
    let attempt = 0;
    let lastError: unknown;
    // Bila percobaan langsung ditolak 403, coba mirror lebih dulu daripada
    // proxy: mirror memakai IP lain dan tidak menambah beban sumber.
    let preferMirror = false;
    // Mirror hanya dicoba sekali. Tanpa penanda ini mirror yang juga 403
    // diulang di semua percobaan dan proxy publik tidak pernah dipakai
    // (kuronime: mirror translate.goog 403 terus, padahal 4/6 proxy tembus).
    let triedMirror = false;
    // Host asli dicoba lebih dulu: sebagian sumber (mis. oploverz.xin)
    // masih menyajikan data padahal domain dasarnya sudah lain. Host aktif
    // hanya dipakai sebagai cadangan ketika host asli gagal.
    const canonicalUrl = canonicalSourceUrl(this.sourceKey, url);
    let activeUrl = url;
    let triedCanonical = canonicalUrl === url;

    while (attempt < maxAttempts) {
      attempt += 1;
      try {
        return await this.enqueue(async () => {
          await sleep(this.minDelayMs);
          const controller = new AbortController();
          // Percobaan ulang tidak perlu menunggu 20 detik lagi: hampir semua
          // kegagalan adalah host mati/terblokir yang tetap tidak menjawab.
          // Memangkas timeout percobaan ke-2 dst. dari 20 → 10 detik memangkas
          // waktu job gagal (dulu rata-rata 87 detik/job) hampir setengah.
          const timeoutMs = options.timeoutMs ?? (attempt === 1 ? 20_000 : 10_000);
          const timer = setTimeout(() => controller.abort(), timeoutMs);
          try {
            const sessionCookie = useSession ? this.cookieHeader() : null;
            // Percobaan 1 selalu langsung: sumber yang tidak diblokir
            // (samehadaku/oploverz) tidak perlu membayar latensi proxy.
            // Percobaan 2 memakai proxy bergiliran (atau mirror bila pool
            // kosong), percobaan 3 memakai mirror translate.goog untuk GET.
            const canMirror =
              !init.body && (init.method ?? "GET").toUpperCase() === "GET";
            let targetUrl = activeUrl;
            let dispatcher: ReturnType<typeof proxyDispatcherFor> | null = null;
            let mirror: ReturnType<typeof mirrorFor> | null = null;

            if (attempt === 3 && canMirror && !preferMirror) {
              mirror = mirrorFor(activeUrl);
              if (mirror) targetUrl = mirror.url;
              else dispatcher = proxyDispatcherFor(this.sourceKey);
            } else if (attempt > 1) {
              if (preferMirror && canMirror && !triedMirror) {
                mirror = mirrorFor(activeUrl);
                if (mirror) targetUrl = mirror.url;
              }
              if (!mirror) {
                dispatcher = proxyDispatcherFor(this.sourceKey);
                if (!dispatcher && canMirror && !triedMirror) {
                  mirror = mirrorFor(activeUrl);
                  if (mirror) targetUrl = mirror.url;
                }
              }
            }
            if (mirror) triedMirror = true;

            const response = await fetch(targetUrl, {
              ...init,
              signal: controller.signal,
              redirect: "follow",
              ...(dispatcher ? { dispatcher } : {}),
              headers: {
                "user-agent":
                  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36",
                accept: "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8",
                ...(init.headers ?? {}),
                ...(sessionCookie ? { cookie: sessionCookie } : {}),
              },
            } as RequestInit);
            if (useSession) this.addCookies(response);
            if (!response.ok) {
              throw new SourceRequestError(
                `Permintaan sumber gagal (${response.status}) [${this.sourceKey}@${hostnameOf(targetUrl)}]`,
                url,
                response.status,
                retryAfterMs(response.headers.get("retry-after"))
              );
            }
            let text = await response.text();
            // Halaman tantangan Cloudflare datang dengan status 200 tetapi
            // tidak berisi konten. Perlakukan sebagai terblokir agar dicoba
            // lewat proxy/mirror.
            if (isCloudflareChallenge(text)) {
              throw new SourceRequestError(
                `Permintaan sumber gagal (403) [${this.sourceKey}@${hostnameOf(targetUrl)}]`,
                url,
                403,
                null
              );
            }
            if (mirror) {
              text = restoreMirroredUrls(text, mirror.hostname, mirror.mirrorHost);
            }
            if (!options.allowEmpty && !text.trim()) {
              throw new SourceRequestError("Respons sumber kosong", url, response.status);
            }
            reportProxyResult(this.sourceKey, true);
            // Sumber sehat lagi: kembalikan jeda ke nilai dasar.
            this.minDelayMs = this.baseDelayMs;
            return text;
          } finally {
            clearTimeout(timer);
          }
        });
      } catch (error) {
        lastError = error;
        const retryable =
          !(error instanceof SourceRequestError) ||
          error.status === 429 ||
          error.status === 403 ||
          error.status === null ||
          (error.status !== null && error.status >= 500);
        if (!retryable || attempt >= maxAttempts) break;
        reportProxyResult(this.sourceKey, false);
        rotateProxy(this.sourceKey, true);

        const status =
          error instanceof SourceRequestError ? error.status : null;
        const blocked = status === 403 || status === 429;
        // Host asli gagal (mati/terblokir): percobaan berikutnya pakai host aktif.
        if (!triedCanonical && (status === null || status === 403 || status === 404)) {
          activeUrl = canonicalUrl;
          triedCanonical = true;
        }
        if (status === 403) preferMirror = true;
        // 429 = kena batas laju. Perlambat sumber ini untuk sementara supaya
        // permintaan berikutnya tidak langsung ditolak lagi.
        if (status === 429) {
          this.minDelayMs = Math.min(Math.max(this.minDelayMs * 2, 800), 6000);
        }
        const baseWait =
          error instanceof SourceRequestError && error.retryAfterMs !== null
            ? Math.min(error.retryAfterMs, 30_000)
            : 1000 * 2 ** (attempt - 1);
        // 403/429 berarti sumber sedang membatasi; beri jeda lebih panjang
        // sebelum mencoba proxy lain.
        const serverWait = blocked
          ? Math.max(baseWait, 2_000 * attempt)
          : baseWait;
        await sleep(serverWait);
      }
    }

    throw lastError instanceof Error ? lastError : new Error("Permintaan sumber gagal");
  }

  async requestText(
    url: string,
    init: RequestInit = {},
    options: { maxAttempts?: number; timeoutMs?: number; allowEmpty?: boolean } = {}
  ): Promise<string> {
    return this.requestTextInternal(url, init, options, false);
  }

  async requestSessionText(
    url: string,
    init: RequestInit = {},
    options: { maxAttempts?: number; timeoutMs?: number; allowEmpty?: boolean } = {}
  ): Promise<string> {
    return this.requestTextInternal(url, init, options, true);
  }

  async requestJson<T>(url: string, init: RequestInit = {}): Promise<T> {
    const text = await this.requestText(url, init);
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new SourceRequestError("Respons sumber bukan JSON", url);
    }
  }

  async requestForm(url: string, form: Record<string, string>): Promise<string> {
    return this.requestText(
      url,
      {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded; charset=UTF-8",
          "x-requested-with": "XMLHttpRequest",
        },
        body: new URLSearchParams(form),
      },
      { maxAttempts: 2 }
    );
  }
}

export interface MediaProbeResult {
  bytesVerified: number;
  contentType: string | null;
  finalUrl: string;
}

function startsWithText(bytes: Uint8Array, text: string): boolean {
  if (bytes.length < text.length) return false;
  for (let i = 0; i < text.length; i += 1) {
    if (bytes[i] !== text.charCodeAt(i)) return false;
  }
  return true;
}

function looksLikeVideo(bytes: Uint8Array): boolean {
  if (bytes.length < 8) return false;
  // ISO BMFF (MP4/M4V): bytes 4..7 are "ftyp".
  if (bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) {
    return true;
  }
  // WebM/Matroska.
  if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) {
    return true;
  }
  // HLS playlist (.m3u8) — sumber seperti Otakudesu/Kuronime menyajikan HLS.
  if (startsWithText(bytes, "#EXTM3U")) return true;
  // MPEG-TS: sync byte 0x47 dan berulang tiap 188 byte.
  if (bytes[0] === 0x47 && (bytes.length < 189 || bytes[188] === 0x47)) return true;
  // FLV.
  if (startsWithText(bytes, "FLV")) return true;
  // AVI (RIFF....AVI ).
  if (startsWithText(bytes, "RIFF") && startsWithText(bytes.subarray(8), "AVI ")) return true;
  return false;
}

/**
 * Proves the media URL actually serves video bytes. This only reads the first
 * chunk and cancels the body, so it cannot download a full episode.
 */
export async function probeMediaStream(
  url: string,
  headers: Record<string, string> = {}
): Promise<MediaProbeResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  try {
    const response = await fetch(url, {
      method: "GET",
      redirect: "follow",
      signal: controller.signal,
      headers: {
        "user-agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36",
        range: "bytes=0-65535",
        ...headers,
      },
    });

    if (response.status !== 200 && response.status !== 206) {
      throw new SourceRequestError(
        `Media menjawab dengan status ${response.status}`,
        url,
        response.status
      );
    }

    const contentType = response.headers.get("content-type");
    if (contentType && /text\/html|application\/json/i.test(contentType)) {
      throw new SourceRequestError("Media mengembalikan halaman, bukan video", url, response.status);
    }

    const reader = response.body?.getReader();
    if (!reader) {
      throw new SourceRequestError("Media tidak memiliki body", url, response.status);
    }

    let firstChunk: Uint8Array | null = null;
    while (!firstChunk) {
      const chunk = await reader.read();
      if (chunk.done) break;
      if (chunk.value && chunk.value.length > 0) firstChunk = chunk.value;
    }
    await reader.cancel().catch(() => undefined);

    if (!firstChunk || firstChunk.length < 8) {
      throw new SourceRequestError("Media kosong atau terlalu pendek", url, response.status);
    }
    if (!looksLikeVideo(firstChunk)) {
      const head = Buffer.from(firstChunk.subarray(0, 8)).toString("hex");
      throw new SourceRequestError(
        `Byte awal bukan video yang dikenal (content-type=${contentType ?? "?"}, awal=${head})`,
        url,
        response.status
      );
    }

    return {
      bytesVerified: firstChunk.length,
      contentType,
      finalUrl: response.url || url,
    };
  } catch (error) {
    if (error instanceof SourceRequestError) throw error;
    if (error instanceof Error && error.name === "AbortError") {
      throw new SourceRequestError("Waktu pemeriksaan media habis", url, null);
    }
    throw new SourceRequestError(
      error instanceof Error ? error.message : "Pemeriksaan media gagal",
      url
    );
  } finally {
    clearTimeout(timer);
  }
}

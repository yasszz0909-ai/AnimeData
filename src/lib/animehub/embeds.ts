import * as cheerio from "cheerio";

import { SourceHttpClient, SourceRequestError } from "./source-http";

export interface ResolvedEmbed {
  mediaUrl: string;
  mediaType: "mp4" | "hls";
  headers: Record<string, string>;
  server: string;
}

const browserHeaders = {
  "user-agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36",
};

export function isUnsupportedEmbedHostError(error: unknown): boolean {
  return (
    error instanceof Error && error.message.startsWith("Host embed belum didukung")
  );
}

/**
 * A remote player that runs its own JavaScript can be embedded even when the
 * direct HLS/MP4 URL is not present in its HTML. We only accept the fallback
 * when the page itself responds successfully.
 */
export async function verifyEmbedPage(
  client: SourceHttpClient,
  embedUrl: string,
  referer: string
): Promise<boolean> {
  try {
    const html = await client.requestText(
      embedUrl,
      { headers: { referer } },
      // 3 percobaan: langsung, proxy bergiliran, lalu mirror translate.goog.
      { maxAttempts: 3 }
    );
    return /<html|<iframe|<script/i.test(html);
  } catch {
    return false;
  }
}

function decodeHtmlScript(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\\u003d/gi, "=")
    .replace(/\\u0026/gi, "&")
    .replace(/\\u003c/gi, "<")
    .replace(/\\u003e/gi, ">")
    .replace(/\\\//g, "/");
}

function isDirectMediaUrl(url: string): boolean {
  return /\.(?:mp4|webm|m3u8)(?:[?#]|$)/i.test(url);
}

function mediaTypeFromUrl(url: string): "mp4" | "hls" {
  return /\.m3u8(?:[?#]|$)/i.test(url) ? "hls" : "mp4";
}

function qualityFromItag(itag: number): number {
  const table: Record<number, number> = {
    18: 360,
    22: 720,
    37: 1080,
    43: 360,
    44: 480,
    45: 720,
    46: 1080,
    59: 480,
    78: 480,
  };
  return table[itag] ?? itag;
}

function decodeEscapedUrl(value: string): string {
  return value
    .replace(/\\u002[fF]/g, "/")
    .replace(/\\\//g, "/")
    .replace(/&amp;/g, "&")
    .replace(/\\u0026/gi, "&")
    .trim();
}

function collectJsonMediaUrls(value: unknown, output: string[], depth = 0): void {
  if (depth > 8 || value === null || value === undefined) return;
  if (typeof value === "string") {
    if (/^https?:\/\//i.test(value)) output.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectJsonMediaUrls(item, output, depth + 1);
    return;
  }
  if (typeof value !== "object") return;
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    const normalizedKey = key.toLowerCase();
    if (
      typeof nested === "string" &&
      /^(url|file|src|source|video|videourl|stream|streamurl|hls|contenturl|playlist)$/.test(
        normalizedKey
      )
    ) {
      const candidate = decodeEscapedUrl(nested);
      if (/^https?:\/\//i.test(candidate)) output.push(candidate);
    } else {
      collectJsonMediaUrls(nested, output, depth + 1);
    }
  }
}

function extractGenericMedia(html: string, embedUrl: string): string | null {
  const decoded = decodeEscapedUrl(html);
  const candidates: string[] = [];

  const add = (value: string | undefined) => {
    if (!value) return;
    const candidate = decodeEscapedUrl(value);
    if (!/^https?:\/\//i.test(candidate)) return;
    try {
      const parsed = new URL(candidate);
      if (parsed.hostname === new URL(embedUrl).hostname) return;
    } catch {
      return;
    }
    candidates.push(candidate);
  };

  for (const match of decoded.matchAll(
    /https?:\/\/[^"'\\\s<>]+googlevideo\.com\/videoplayback[^"'\\\s<>]*/gi
  )) {
    add(match[0]);
  }
  for (const match of decoded.matchAll(
    /https?:\/\/[^"'\\\s<>]+\.(?:m3u8|mp4)(?:\?[^"'\\\s<>]*)?/gi
  )) {
    add(match[0]);
  }

  // Many players initialize a JavaScript object instead of exposing a direct
  // video element. Parse any JSON-ish config and collect common URL fields.
  const objectMatches = decoded.match(/\{[\s\S]{0,40000}\}/g) ?? [];
  for (const objectMatch of objectMatches.slice(0, 20)) {
    try {
      const parsed = JSON.parse(objectMatch);
      collectJsonMediaUrls(parsed, candidates);
    } catch {
      // Not JSON, or larger than our bounded object window.
    }
  }

  const unique = Array.from(new Set(candidates));
  unique.sort((a, b) => {
    const score = (url: string) => {
      let value = 0;
      if (/\.m3u8(?:\?|$)/i.test(url) || /\/manifest\/|\/playlist\.m3u8/i.test(url)) value += 3;
      if (/\.mp4(?:\?|$)/i.test(url)) value += 2;
      if (/googlevideo\.com\/videoplayback/i.test(url)) value += 1;
      return value;
    };
    return score(b) - score(a);
  });
  return unique[0] ?? null;
}

function extractBloggerMedia(html: string): string | null {
  const decoded = decodeHtmlScript(html);
  const candidates = decoded.match(
    /https:\/\/[^"'\\\s<]+googlevideo\.com\/videoplayback[^"'\\\s<]*/g
  );
  if (!candidates?.length) return null;

  const unique = Array.from(new Set(candidates));
  unique.sort((a, b) => {
    const aItag = Number(a.match(/[?&]itag=(\d+)/)?.[1] ?? 0);
    const bItag = Number(b.match(/[?&]itag=(\d+)/)?.[1] ?? 0);
    return qualityFromItag(bItag) - qualityFromItag(aItag);
  });
  return unique[0] ?? null;
}

/**
 * Resolve the common player embeds used by the Indonesian anime sources.
 * It intentionally returns only metadata; the caller still byte-verifies the
 * media with probeMediaStream before persisting it.
 */
export async function resolveEmbedMedia(
  client: SourceHttpClient,
  embedUrl: string,
  referer: string
): Promise<ResolvedEmbed> {
  const host = (() => {
    try {
      return new URL(embedUrl).hostname.toLowerCase();
    } catch {
      return "";
    }
  })();

  if (isDirectMediaUrl(embedUrl)) {
    return {
      mediaUrl: embedUrl,
      mediaType: mediaTypeFromUrl(embedUrl),
      headers: { ...browserHeaders, referer },
      server: host || "direct",
    };
  }

  const headers = { ...browserHeaders, referer };

  if (host.includes("filedon") || host.includes("uservideo") || host.includes("userdrive") || host.includes("samevideo")) {
    const html = await client.requestText(embedUrl, { headers }, { maxAttempts: 3 });
    const $ = cheerio.load(html);
    const dataPage = $("[data-page]").first().attr("data-page");
    if (!dataPage) throw new SourceRequestError("Data video Filedon tidak ditemukan", embedUrl);
    try {
      const parsed = JSON.parse(dataPage) as { props?: { url?: unknown } };
      const mediaUrl = typeof parsed.props?.url === "string" ? parsed.props.url : "";
      if (mediaUrl) {
        return { mediaUrl, mediaType: mediaTypeFromUrl(mediaUrl), headers, server: "filedon" };
      }
    } catch {
      // Fall through to the generic source scan below.
    }
    const fallback = html.match(/https:\/\/[^"'\\\s<]+\.(?:mp4|m3u8)[^"'\\\s<]*/i)?.[0];
    if (fallback) {
      return { mediaUrl: fallback, mediaType: mediaTypeFromUrl(fallback), headers, server: "filedon" };
    }
    throw new SourceRequestError("URL video Filedon tidak ditemukan", embedUrl);
  }

  if (host.includes("desustream")) {
    const html = await client.requestText(embedUrl, { headers }, { maxAttempts: 3 });
    const sources = html.match(/\{file:"(https?:[^"]+)"\}/g) ?? [];
    for (const source of sources) {
      const mediaUrl = source.match(/file:"([^"]+)"/)?.[1];
      if (mediaUrl) {
        return { mediaUrl, mediaType: mediaTypeFromUrl(mediaUrl), headers, server: "desustream" };
      }
    }
    throw new SourceRequestError("URL video desustream tidak ditemukan", embedUrl);
  }

  if (host.includes("mp4upload")) {
    const html = await client.requestText(embedUrl, { headers }, { maxAttempts: 3 });
    const mediaUrl = html.match(/https:\/\/[^"'\\\s<]+\.mp4[^"'\\\s<]*/i)?.[0];
    if (mediaUrl) return { mediaUrl, mediaType: "mp4", headers, server: "mp4upload" };
    throw new SourceRequestError("URL video mp4upload tidak ditemukan", embedUrl);
  }

  if (host.includes("blogger") || host.includes("blogspot")) {
    const html = await client.requestText(embedUrl, { headers }, { maxAttempts: 3 });
    const mediaUrl = extractBloggerMedia(html);
    if (!mediaUrl) throw new SourceRequestError("URL video Blogger tidak ditemukan", embedUrl);
    return {
      mediaUrl,
      mediaType: "mp4",
      headers: { ...browserHeaders, referer: "https://www.blogger.com/" },
      server: "blogger",
    };
  }

  // Fallback for newly added player domains. We still resolve the actual media
  // URL and return it to the caller, which must byte-probe it before persisting.
  const html = await client.requestText(embedUrl, { headers }, { maxAttempts: 3 });
  const genericMediaUrl = extractGenericMedia(html, embedUrl);
  if (genericMediaUrl) {
    return {
      mediaUrl: genericMediaUrl,
      mediaType: mediaTypeFromUrl(genericMediaUrl),
      headers,
      server: host || "embed",
    };
  }

  throw new SourceRequestError(`Host embed belum didukung: ${host || embedUrl}`, embedUrl);
}

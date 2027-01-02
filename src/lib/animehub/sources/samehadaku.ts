import * as cheerio from "cheerio";

import { SAMEHADAKU_BASE_URL, STREAM_URL_TTL_MS } from "../config";
import type {
  AnimeSourceAdapter,
  SourceAnimeDetail,
  SourceAnimeListItem,
  SourceDiscoveryPage,
  SourceEpisodeListItem,
  SourceEpisodeResolution,
  SourceSection,
} from "../adapter";
import { resolveEmbedMedia, verifyEmbedPage } from "../embeds";
import {
  NoPlayableStreamError,
  SourceHttpClient,
  SourceRequestError,
  probeMediaStream,
} from "../source-http";
import {
  cleanText,
  decodeBase64,
  normalizeSourceStatus,
  parseEpisodeKind,
  parseTotalEpisodes,
  parseYear,
  slugFromUrl,
} from "../text";
import type { SourceStatus } from "../types";

function absoluteUrl(value: string | null | undefined, base: string): string | null {
  if (!value) return null;
  try {
    return new URL(value, base).toString();
  } catch {
    return null;
  }
}

/** Samehadaku's player markup still points at a retired API host. The same
 * path and token on the main host redirects to the live player. */
function normalizePlayerHost(value: string): string {
  try {
    const url = new URL(value);
    if (url.hostname === "api.streamapi.info") {
      url.hostname = "streamapi.info";
      return url.toString();
    }
  } catch {
    // Leave malformed URLs unchanged so the caller can report them.
  }
  return value;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function labelValue($: cheerio.CheerioAPI, label: string): string {
  const lower = label.toLowerCase();
  const spans = $(".single-info .infox .spe span, .info-content .spe span");
  for (let index = 0; index < spans.length; index += 1) {
    const span = spans.eq(index);
    const text = cleanText(span.text());
    if (!text.toLowerCase().startsWith(lower)) continue;
    return cleanText(text.slice(label.length).replace(/^:\s*/, ""));
  }
  return "";
}

export class SamehadakuAdapter implements AnimeSourceAdapter {
  source = "samehadaku";
  private readonly client = new SourceHttpClient(undefined, undefined, "samehadaku");

  async discoverPage(section: SourceSection, page: number): Promise<SourceDiscoveryPage> {
    const url =
      page <= 1
        ? `${SAMEHADAKU_BASE_URL}/anime/?status=${section}&type=&order=update`
        : `${SAMEHADAKU_BASE_URL}/anime/page/${page}/?status=${section}&type=&order=update`;
    const html = await this.client.requestText(url);
    const $ = cheerio.load(html);
    const items: SourceAnimeListItem[] = [];

    $("article.bs").each((_, element) => {
      const card = $(element);
      const link = card.find("a").first().attr("href");
      if (!link) return;
      const title =
        cleanText(card.find(".tt h2").first().text()) ||
        cleanText(card.find("h2").first().text()) ||
        cleanText(card.find("a").first().attr("title") ?? "");
      if (!title) return;

      items.push({
        source: this.source,
        sourceId: slugFromUrl(link),
        sourceUrl: absoluteUrl(link, SAMEHADAKU_BASE_URL) ?? link,
        title,
        posterUrl: absoluteUrl(card.find("img").first().attr("src"), SAMEHADAKU_BASE_URL),
        sourceStatus: normalizeSourceStatus(
          card.find(".epx").first().text(),
          section === "completed" ? "COMPLETED" : "ONGOING"
        ),
        latestEpisodeLabel: null,
      });
    });

    const nextHref = $(".pagination a.next, .pagination .next a, .hpage a.r").first().attr("href");
    const hasNextPage =
      Boolean(nextHref) ||
      $(`.pagination a[href*="/page/${page + 1}"], .hpage a[href*="/page/${page + 1}"]`).length > 0;

    return {
      items: items.filter((item, index, all) => all.findIndex((candidate) => candidate.sourceId === item.sourceId) === index),
      hasNextPage,
      page,
    };
  }

  async fetchAnimeDetail(slug: string, fallbackStatus: SourceStatus): Promise<SourceAnimeDetail> {
    const sourceUrl = `${SAMEHADAKU_BASE_URL}/anime/${encodeURIComponent(slug)}/`;
    const html = await this.client.requestText(sourceUrl);
    const $ = cheerio.load(html);
    const title =
      cleanText($(".single-info .infox .infolimit h2").first().text()) ||
      cleanText($("h1.entry-title, h1").first().text());
    if (!title) throw new SourceRequestError("Judul anime Samehadaku tidak ditemukan", sourceUrl);

    const episodeByNumber = new Map<number, SourceEpisodeListItem>();
    // Samehadaku renders both the new numeric layout (slug-12/) and the older
    // WordPress layout (slug-episode-12-subtitle-indonesia/). Matching only
    // the old short form made the adapter ignore every real link and invent
    // numeric URLs that return 404.
    const episodeRegex = new RegExp(
      `^${escapeRegex(slug)}(?:-episode)?-(\\d+)(?:-subtitle-indonesia)?/?$`,
      "i"
    );
    $("a[href]").each((_, element) => {
      const link = $(element).attr("href");
      if (!link) return;
      let path = "";
      try {
        path = new URL(link, SAMEHADAKU_BASE_URL).pathname.replace(/^\/+/, "");
      } catch {
        return;
      }
      const match = path.match(episodeRegex);
      if (!match) return;
      const number = Number(match[1]);
      if (!Number.isInteger(number) || number < 1 || episodeByNumber.has(number)) return;
      const episodeTitle = cleanText($(element).text()) || `Episode ${number}`;
      episodeByNumber.set(number, {
        // Never use the bare episode number as the global source key: every
        // anime would share "1", "2", ... and later titles would overwrite the
        // episode sources of earlier titles. The path is unique per anime.
        sourceId: path,
        sourceUrl: absoluteUrl(link, SAMEHADAKU_BASE_URL) ?? link,
        title: episodeTitle,
        number,
        kind: parseEpisodeKind(episodeTitle),
        airedAt: null,
      });
    });

    const totalEpisodes = parseTotalEpisodes(
      labelValue($, "Episodes") || labelValue($, "Total Episode")
    );
    const useEpisodeWord = Array.from(episodeByNumber.values()).some((episode) =>
      /-episode-\d+(?:-subtitle-indonesia)?\/?$/i.test(episode.sourceId)
    );
    if (totalEpisodes) {
      for (let number = 1; number <= Math.min(totalEpisodes, 2000); number += 1) {
        if (episodeByNumber.has(number)) continue;
        const path = useEpisodeWord
          ? `${slug}-episode-${number}-subtitle-indonesia/`
          : `${slug}-${number}/`;
        const title = `Episode ${number}`;
        episodeByNumber.set(number, {
          sourceId: path,
          sourceUrl: absoluteUrl(path, SAMEHADAKU_BASE_URL) ?? SAMEHADAKU_BASE_URL,
          title,
          number,
          kind: parseEpisodeKind(title),
          airedAt: null,
        });
      }
    }
    const episodes = Array.from(episodeByNumber.values()).sort((a, b) => a.number - b.number);
    const latest = episodes[episodes.length - 1]?.number ?? null;
    const statusText = labelValue($, "Status");
    const releasedText = labelValue($, "Released");
    const type = labelValue($, "Type") || labelValue($, "Tipe");

    return {
      source: this.source,
      sourceId: slug,
      sourceUrl,
      title,
      posterUrl:
        absoluteUrl($(".single-info .thumb img").first().attr("src"), SAMEHADAKU_BASE_URL) ??
        absoluteUrl($("meta[property='og:image']").attr("content"), SAMEHADAKU_BASE_URL),
      sourceStatus: normalizeSourceStatus(statusText, fallbackStatus),
      latestEpisodeLabel: latest ? `Episode ${latest}` : null,
      alternativeTitle: cleanText($(".alter").first().text()) || null,
      synopsis: cleanText(
        $(".entry-content[itemprop='description'], .info-content .desc, .desc.mindes").first().text()
      ),
      type: type || null,
      year: parseYear(releasedText),
      totalEpisodes,
      genres: Array.from(
        new Set($(".genxed a, .genres a").map((_, element) => cleanText($(element).text())).get().filter(Boolean))
      ),
      episodes,
    };
  }

  /** Samehadaku punya dua bentuk URL episode: `slug-12/` dan
   * `slug-episode-12-subtitle-indonesia/`. URL lama di database bisa memakai
   * bentuk yang sudah 404, jadi coba bentuk lainnya sebelum menyerah. */
  private alternateEpisodeUrls(episodeUrl: string): string[] {
    const candidates: string[] = [];
    try {
      const url = new URL(episodeUrl);
      const name = url.pathname.replace(/^\/+|\/+$/g, "");
      const shortForm = name.match(/^(.+)-(\d+)$/);
      if (shortForm) {
        candidates.push(`${url.origin}/${shortForm[1]}-episode-${shortForm[2]}-subtitle-indonesia/`);
      }
      const longForm = name.match(/^(.+)-episode-(\d+)-subtitle-indonesia$/);
      if (longForm) {
        candidates.push(`${url.origin}/${longForm[1]}-episode-${longForm[2]}/`);
        candidates.push(`${url.origin}/${longForm[1]}-${longForm[2]}/`);
      }
    } catch {
      return candidates;
    }
    return candidates;
  }

  async resolveEpisodeStream(
    episodeUrl: string,
    onProgress?: (stage: string) => void
  ): Promise<SourceEpisodeResolution> {
    onProgress?.("membaca halaman episode Samehadaku");
    let html: string;
    try {
      html = await this.client.requestText(episodeUrl);
    } catch (error) {
      if (!(error instanceof SourceRequestError) || error.status !== 404) throw error;
      const candidates = this.alternateEpisodeUrls(episodeUrl);
      let recovered: string | null = null;
      for (const candidate of candidates) {
        try {
          onProgress?.(`URL episode 404, mencoba ${candidate}`);
          recovered = await this.client.requestText(candidate);
          break;
        } catch {
          // Coba bentuk URL berikutnya.
        }
      }
      if (recovered === null) throw error;
      html = recovered;
    }
    const $ = cheerio.load(html);
    const embeds: Array<{ embedUrl: string; server: string }> = [];
    const seen = new Set<string>();

    const pushEmbed = (embedUrl: string | undefined, server = "samehadaku"): void => {
      const absolute = absoluteUrl(embedUrl, SAMEHADAKU_BASE_URL);
      if (!absolute) return;
      const normalizedUrl = normalizePlayerHost(absolute);
      if (normalizedUrl !== absolute) {
        let originalHost = "player";
        let normalizedHost = "player";
        try {
          originalHost = new URL(absolute).host;
          normalizedHost = new URL(normalizedUrl).host;
        } catch {
          // Keep the fallback labels for malformed URLs.
        }
        onProgress?.(`host player ${originalHost} dinormalisasi ke ${normalizedHost}`);
      }
      if (seen.has(normalizedUrl)) return;
      seen.add(normalizedUrl);
      embeds.push({ embedUrl: normalizedUrl, server });
    };

    $("select.mirror option, select[name='server'] option, select#mirror option").each((_, element) => {
      const value = $(element).attr("value") ?? "";
      if (!value) return;
      const server = cleanText($(element).text()) || "samehadaku";
      if (/^https?:\/\//i.test(value)) {
        pushEmbed(value, server);
        return;
      }
      const decoded = decodeBase64(value);
      if (!decoded) return;
      const $decoded = cheerio.load(decoded);
      pushEmbed($decoded("iframe").first().attr("src"), server);
    });

    $("iframe").each((_, element) => {
      pushEmbed($(element).attr("src"), "samehadaku");
    });

    if (embeds.length === 0) {
      throw new NoPlayableStreamError("Server player Samehadaku tidak ditemukan", episodeUrl);
    }

    let lastError: unknown;
    for (const embed of embeds) {
      try {
        onProgress?.(`menyelesaikan embed ${embed.server}`);
        const media = await resolveEmbedMedia(this.client, embed.embedUrl, episodeUrl);
        const probe = await probeMediaStream(media.mediaUrl, media.headers);
        onProgress?.(`stream terverifikasi (${probe.bytesVerified} byte)`);
        return {
          embedUrl: embed.embedUrl,
          mediaUrl: media.mediaUrl,
          mediaType: media.mediaType,
          playbackMode: "direct",
          quality: "default",
          server: media.server,
          headers: media.headers,
          expiresAt: new Date(Date.now() + STREAM_URL_TTL_MS).toISOString(),
          bytesVerified: probe.bytesVerified,
        };
      } catch (error) {
        lastError = error;
      }
    }

    for (const embed of embeds) {
      onProgress?.(`memeriksa player embed ${embed.server}`);
      if (await verifyEmbedPage(this.client, embed.embedUrl, episodeUrl)) {
        return {
          embedUrl: embed.embedUrl,
          mediaUrl: "",
          mediaType: "mp4",
          playbackMode: "embed",
          quality: "default",
          server: embed.server,
          headers: {},
          expiresAt: null,
          bytesVerified: 0,
        };
      }
    }

    throw lastError instanceof Error
      ? lastError
      : new NoPlayableStreamError("Tidak ada stream Samehadaku yang bisa diverifikasi", episodeUrl);
  }

  async resolveStoredEmbed(embedUrl: string): Promise<{
    mediaUrl: string;
    mediaType: "mp4" | "hls";
    headers: Record<string, string>;
  }> {
    const media = await resolveEmbedMedia(this.client, normalizePlayerHost(embedUrl), `${SAMEHADAKU_BASE_URL}/`);
    return {
      mediaUrl: media.mediaUrl,
      mediaType: media.mediaType,
      headers: media.headers,
    };
  }
}

export function createSamehadakuAdapter(): SamehadakuAdapter {
  return new SamehadakuAdapter();
}

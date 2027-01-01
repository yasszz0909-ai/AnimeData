import * as cheerio from "cheerio";

import { KURONIME_BASE_URL, STREAM_URL_TTL_MS } from "../config";
import type {
  AnimeSourceAdapter,
  SourceAnimeDetail,
  SourceAnimeListItem,
  SourceDiscoveryPage,
  SourceEpisodeListItem,
  SourceEpisodeResolution,
  SourceSection,
} from "../adapter";
import { resolveEmbedMedia } from "../embeds";
import {
  NoPlayableStreamError,
  SourceHttpClient,
  SourceRequestError,
  probeMediaStream,
} from "../source-http";
import {
  cleanText,
  normalizeSourceStatus,
  parseEpisodeKind,
  parseTotalEpisodes,
  parseYear,
  slugFromUrl,
} from "../text";
import type { SourceStatus } from "../types";

interface KuronimeEpisodeData {
  number: number;
  slug: string;
  title: string;
  href: string;
}

interface KuronimeAnimeData {
  slug: string;
  title: string;
  poster?: string | null;
  banner?: string | null;
  type?: string | null;
  year?: number | null;
  status?: string | null;
  alternativeTitle?: string | null;
  english?: string | null;
  japanese?: string | null;
  description?: string | null;
  episodes?: { released?: number; total?: number };
  genres?: Array<string | { name?: string; title?: string; label?: string }>;
}

interface KuronimePageProps {
  anime?: KuronimeAnimeData;
  episodes?: KuronimeEpisodeData[];
  episode?: {
    number?: number;
    servers?: Array<Record<string, unknown>>;
  };
}

interface KuronimePageData {
  props?: KuronimePageProps;
}

function absoluteUrl(value: string | null | undefined, base: string): string | null {
  if (!value) return null;
  try {
    return new URL(value, base).toString();
  } catch {
    return null;
  }
}

function pageDataFromHtml(html: string): KuronimePageData | null {
  const $ = cheerio.load(html);
  const script = $("script[data-page]").filter((_, element) => {
    return ($(element).attr("data-page") ?? "").toLowerCase() === "app";
  }).first();
  const raw = script.html() ?? script.text();
  if (!raw.trim()) return null;
  try {
    return JSON.parse(raw) as KuronimePageData;
  } catch {
    return null;
  }
}

function genreNames(anime: KuronimeAnimeData | undefined): string[] {
  if (!anime) return [];
  return Array.from(
    new Set(
      (anime.genres ?? [])
        .map((genre) =>
          typeof genre === "string" ? genre : genre.name ?? genre.title ?? genre.label ?? ""
        )
        .map((genre) => cleanText(genre))
        .filter(Boolean)
    )
  );
}

export class KuronimeAdapter implements AnimeSourceAdapter {
  source = "kuronime";
  private readonly client = new SourceHttpClient(
    Number(process.env.KURONIME_DELAY_MS ?? 900),
    Number(process.env.KURONIME_CONCURRENCY ?? 1),
    "kuronime"
  );

  async discoverPage(section: SourceSection, page: number): Promise<SourceDiscoveryPage> {
    const url = `${KURONIME_BASE_URL}/anime?page=${page}&status=${section}&sub=&order=update`;
    const html = await this.client.requestText(url);
    const $ = cheerio.load(html);
    const items: SourceAnimeListItem[] = [];

    $("article.group, article").each((_, element) => {
      const card = $(element);
      const link = card.find("a[href*='/anime/']").first().attr("href");
      if (!link) return;
      const sourceUrl = absoluteUrl(link, KURONIME_BASE_URL) ?? link;
      const title =
        cleanText(card.find("img").first().attr("alt")) ||
        cleanText(card.find("a[aria-label]").first().attr("aria-label") ?? "") ||
        cleanText(card.find(".title, h2, h3").first().text());
      if (!title) return;

      items.push({
        source: this.source,
        sourceId: slugFromUrl(sourceUrl),
        sourceUrl,
        title,
        posterUrl: absoluteUrl(card.find("img").first().attr("src"), KURONIME_BASE_URL),
        sourceStatus: section === "completed" ? "COMPLETED" : "ONGOING",
        latestEpisodeLabel: null,
      });
    });

    const nextHref = $("a[rel='next'], .pagination a.next, .pagination .next a").first().attr("href");
    const hasNextPage =
      Boolean(nextHref) || $(`a[href*='page=${page + 1}']`).length > 0;

    return {
      items: items.filter((item, index, all) => all.findIndex((candidate) => candidate.sourceId === item.sourceId) === index),
      hasNextPage,
      page,
    };
  }

  async fetchAnimeDetail(slug: string, fallbackStatus: SourceStatus): Promise<SourceAnimeDetail> {
    const sourceUrl = `${KURONIME_BASE_URL}/anime/${encodeURIComponent(slug)}`;
    const html = await this.client.requestText(sourceUrl);
    const data = pageDataFromHtml(html);
    const anime = data?.props?.anime;
    if (!anime) throw new SourceRequestError("Data anime Kuronime tidak ditemukan", sourceUrl);

    const released = Number(anime.episodes?.released ?? 0);
    const total = Number(anime.episodes?.total ?? 0);
    const statusFromCounts =
      total <= 0
        ? ""
        : released === 0
          ? "UPCOMING"
          : released >= total
            ? "COMPLETED"
            : "ONGOING";
    const episodeRows = (data?.props?.episodes ?? [])
      .map((episode): SourceEpisodeListItem | null => {
        const number = Number(episode.number);
        if (!Number.isInteger(number) || number < 1) return null;
        const title = cleanText(episode.title) || `Episode ${number}`;
        return {
          sourceId: cleanText(episode.slug) || String(number),
          sourceUrl:
            absoluteUrl(episode.href, KURONIME_BASE_URL) ??
            `${KURONIME_BASE_URL}/${encodeURIComponent(episode.slug)}`,
          title,
          number,
          kind: parseEpisodeKind(title),
          airedAt: null,
        };
      })
      .filter((episode): episode is SourceEpisodeListItem => episode !== null)
      .sort((a, b) => a.number - b.number);

    return {
      source: this.source,
      sourceId: anime.slug || slug,
      sourceUrl,
      title: cleanText(anime.title),
      posterUrl: absoluteUrl(anime.poster ?? anime.banner, KURONIME_BASE_URL),
      sourceStatus: normalizeSourceStatus(statusFromCounts || anime.status, fallbackStatus),
      latestEpisodeLabel: released > 0 ? `Episode ${released}` : null,
      alternativeTitle:
        cleanText(anime.alternativeTitle) ||
        cleanText(anime.english) ||
        cleanText(anime.japanese) ||
        null,
      synopsis: cleanText(anime.description),
      type: cleanText(anime.type) || null,
      year: parseYear(String(anime.year ?? "")) ?? null,
      totalEpisodes: parseTotalEpisodes(String(anime.episodes?.total ?? "")),
      genres: genreNames(anime),
      episodes: episodeRows,
    };
  }

  async resolveEpisodeStream(
    episodeUrl: string,
    onProgress?: (stage: string) => void
  ): Promise<SourceEpisodeResolution> {
    onProgress?.("membaca halaman episode Kuronime");
    const html = await this.client.requestText(episodeUrl);
    const data = pageDataFromHtml(html);
    const servers = data?.props?.episode?.servers ?? [];
    const rawUrls: string[] = [];
    for (const server of servers) {
      const raw =
        (typeof server.url === "string" && server.url) ||
        (typeof server.embedUrl === "string" && server.embedUrl) ||
        (typeof server.link === "string" && server.link) ||
        "";
      if (raw) rawUrls.push(raw);
    }
    if (rawUrls.length === 0) {
      // Halaman episode kadang tidak lagi mengirim daftar server di data
      // halaman. Ambil iframe yang tertanam langsung supaya judul tetap
      // bisa divertifikasi.
      const $page = cheerio.load(html);
      $page("iframe").each((_, element) => {
        const src =
          $page(element).attr("src") ?? $page(element).attr("data-src") ?? "";
        if (src) rawUrls.push(src);
      });
    }
    if (rawUrls.length === 0) {
      throw new NoPlayableStreamError("Server player Kuronime belum tersedia", episodeUrl);
    }

    let lastError: unknown;
    for (const rawUrl of rawUrls) {
      try {
        if (!rawUrl) continue;
        const embedUrl = absoluteUrl(rawUrl, episodeUrl);
        if (!embedUrl) continue;
        onProgress?.("menyelesaikan embed Kuronime");
        const media = await resolveEmbedMedia(this.client, embedUrl, episodeUrl);
        const probe = await probeMediaStream(media.mediaUrl, media.headers);
        return {
          embedUrl,
          mediaUrl: media.mediaUrl,
          mediaType: media.mediaType,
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

    throw lastError instanceof Error
      ? lastError
      : new NoPlayableStreamError("Tidak ada stream Kuronime yang bisa diverifikasi", episodeUrl);
  }

  async resolveStoredEmbed(embedUrl: string): Promise<{
    mediaUrl: string;
    mediaType: "mp4" | "hls";
    headers: Record<string, string>;
  }> {
    const media = await resolveEmbedMedia(this.client, embedUrl, `${KURONIME_BASE_URL}/`);
    return {
      mediaUrl: media.mediaUrl,
      mediaType: media.mediaType,
      headers: media.headers,
    };
  }
}

export function createKuronimeAdapter(): KuronimeAdapter {
  return new KuronimeAdapter();
}

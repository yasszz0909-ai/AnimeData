import * as cheerio from "cheerio";

import {
  OPLOVERZ_API_URL,
  OPLOVERZ_SITE_URL,
  STREAM_URL_TTL_MS,
} from "../config";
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
  normalizeSourceStatus,
  parseEpisodeKind,
  parseEpisodeNumber,
  parseTotalEpisodes,
  parseYear,
  qualityRank,
} from "../text";
import type { SourceStatus } from "../types";

interface OploverzGenre {
  name?: string;
}

interface OploverzSeries {
  slug: string;
  title: string;
  japaneseTitle?: string | null;
  description?: string | null;
  poster?: string | null;
  status?: string | null;
  releaseType?: string | null;
  releaseDate?: string | null;
  totalEpisodes?: number | string | null;
  genres?: OploverzGenre[];
}

interface OploverzEpisode {
  id: number;
  episodeNumber?: string | number | null;
  title?: string | null;
  subbed?: string | null;
  releasedAt?: string | null;
}

interface OploverzListResponse {
  data: OploverzSeries[];
  meta?: {
    currentPage?: number;
    lastPage?: number;
    total?: number;
  };
}

function absoluteUrl(value: string | null | undefined, base: string): string | null {
  if (!value) return null;
  try {
    return new URL(value, base).toString();
  } catch {
    return null;
  }
}

function mapEpisode(series: OploverzSeries, episode: OploverzEpisode): SourceEpisodeListItem {
  const rawNumber = cleanText(String(episode.episodeNumber ?? ""));
  const parsedNumber = Number(rawNumber);
  const fallbackNumber = parseEpisodeNumber(episode.title, null) ?? 1;
  const number = Number.isFinite(parsedNumber) && parsedNumber > 0 ? parsedNumber : fallbackNumber;
  const title = cleanText(episode.title) || `Episode ${number}`;
  const sourceUrl = `${OPLOVERZ_SITE_URL}/series/${encodeURIComponent(series.slug)}/episode/${number}`;

  return {
    sourceId: String(episode.id),
    sourceUrl,
    title,
    number,
    kind: parseEpisodeKind(title),
    airedAt: episode.releasedAt ?? null,
  };
}

/** Ambil slug & nomor episode dari URL gaya `/series/<slug>/episode/<n>` milik host mana pun. */
function parseOploverzEpisodeUrl(
  url: string
): { slug: string; number: string } | null {
  const match = url.match(/\/series\/([^/?#]+)\/episode\/([^/?#]+)/i);
  if (!match) return null;
  return { slug: decodeURIComponent(match[1]), number: decodeURIComponent(match[2]) };
}

export class OploverzAdapter implements AnimeSourceAdapter {
  source = "oploverz";
  private readonly client = new SourceHttpClient(undefined, undefined, "oploverz");

  private async getJson<T>(url: string): Promise<T> {
    const text = await this.client.requestText(url, { headers: { accept: "application/json" } });
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new SourceRequestError("Respons JSON Oploverz tidak valid", url);
    }
  }

  private toListItem(series: OploverzSeries, section: SourceSection): SourceAnimeListItem {
    const normalized = normalizeSourceStatus(
      series.status,
      section === "completed" ? "COMPLETED" : "ONGOING"
    );
    return {
      source: this.source,
      sourceId: series.slug,
      sourceUrl: `${OPLOVERZ_SITE_URL}/series/${series.slug}`,
      title: cleanText(series.title),
      posterUrl: absoluteUrl(series.poster, OPLOVERZ_API_URL),
      sourceStatus: normalized,
      latestEpisodeLabel: null,
    };
  }

  async discoverPage(section: SourceSection, page: number): Promise<SourceDiscoveryPage> {
    const url = `${OPLOVERZ_API_URL}/api/series?page=${page}&pageSize=20`;
    const response = await this.getJson<OploverzListResponse>(url);
    const items = (response.data ?? [])
      .map((series) => this.toListItem(series, section))
      .filter((item) => item.sourceStatus === (section === "completed" ? "COMPLETED" : "ONGOING"));
    const lastPage = Number(response.meta?.lastPage ?? 0);

    return {
      items,
      hasNextPage: Number.isFinite(lastPage) ? page < lastPage : false,
      page,
    };
  }

  async fetchAnimeDetail(slug: string, fallbackStatus: SourceStatus): Promise<SourceAnimeDetail> {
    const detailUrl = `${OPLOVERZ_API_URL}/api/series/${encodeURIComponent(slug)}`;
    const detail = await this.getJson<{ data?: OploverzSeries }>(detailUrl);
    const series = detail.data;
    if (!series) throw new SourceRequestError("Detail anime Oploverz tidak ditemukan", detailUrl);

    const episodesUrl = `${OPLOVERZ_API_URL}/api/series/${encodeURIComponent(slug)}/episodes?pageSize=50`;
    const firstEpisodeResponse = await this.getJson<{
      data?: OploverzEpisode[];
      meta?: { lastPage?: number };
    }>(episodesUrl);
    const rawEpisodes = [...(firstEpisodeResponse.data ?? [])];
    const lastEpisodePage = Math.min(Number(firstEpisodeResponse.meta?.lastPage ?? 1), 50);
    for (let page = 2; page <= lastEpisodePage; page += 1) {
      const episodeResponse = await this.getJson<{ data?: OploverzEpisode[] }>(
        `${episodesUrl}&page=${page}`
      );
      rawEpisodes.push(...(episodeResponse.data ?? []));
    }
    const episodes = rawEpisodes
      .map((episode) => mapEpisode(series, episode))
      .sort((a, b) => a.number - b.number);
    const base = this.toListItem(series, "ongoing");

    return {
      ...base,
      sourceStatus: normalizeSourceStatus(series.status, fallbackStatus),
      alternativeTitle: cleanText(series.japaneseTitle) || null,
      synopsis: cleanText(series.description),
      type: cleanText(series.releaseType) || null,
      year: parseYear(series.releaseDate),
      totalEpisodes: parseTotalEpisodes(String(series.totalEpisodes ?? "")),
      genres: Array.from(new Set((series.genres ?? []).map((genre) => cleanText(genre.name)).filter(Boolean))),
      episodes,
    };
  }

  async resolveEpisodeStream(
    episodeUrl: string,
    onProgress?: (stage: string) => void
  ): Promise<SourceEpisodeResolution> {
    const candidates: Array<{ source: string; url: string }> = [];

    // Jalur utama: API JSON Oploverz (host halaman episode lama sudah 404).
    const parsed = parseOploverzEpisodeUrl(episodeUrl);
    if (parsed) {
      onProgress?.("membaca API episode Oploverz");
      try {
        const apiUrl = `${OPLOVERZ_API_URL}/api/series/${encodeURIComponent(parsed.slug)}/episodes/${encodeURIComponent(parsed.number)}`;
        const payload = await this.getJson<{
          data?: { streamUrl?: Array<{ source?: string | null; url?: string | null }> | null };
        }>(apiUrl);
        for (const stream of payload.data?.streamUrl ?? []) {
          const url = (stream.url ?? "").trim();
          if (!url) continue;
          candidates.push({ source: cleanText(stream.source ?? ""), url });
        }
      } catch (error) {
        onProgress?.(
          `API episode Oploverz gagal: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }

    // Cadangan: baca HTML halaman episode (tema lama yang masih hidup).
    // URL lama di database bisa menunjuk domain yang sudah pindah, jadi
    // bangun ulang URL-nya dari domain aktif agar halaman tetap terbaca.
    if (candidates.length === 0) {
      onProgress?.("membaca halaman episode Oploverz");
      const htmlUrl = parsed
        ? `${OPLOVERZ_SITE_URL}/series/${encodeURIComponent(parsed.slug)}/episode/${encodeURIComponent(parsed.number)}`
        : episodeUrl;
      const html = await this.client.requestText(htmlUrl, {
        headers: { referer: `${OPLOVERZ_SITE_URL}/` },
      });
      cheerio.load(html);
      const blocks = html.match(/streamUrl\s*:\s*\[([\s\S]*?)\]/g) ?? [];

      for (const block of blocks) {
        for (const match of block.matchAll(
          /\{source\s*:\s*["']([^"']+)["']\s*,\s*url\s*:\s*["']([^"']+)["']\s*\}/g
        )) {
          candidates.push({
            source: cleanText(match[1]),
            url: match[2].replace(/\\\//g, "/"),
          });
        }
      }
    }

    if (candidates.length === 0) {
      throw new NoPlayableStreamError("Daftar stream Oploverz tidak ditemukan", episodeUrl);
    }

    candidates.sort((a, b) => qualityRank(b.source) - qualityRank(a.source));
    let lastError: unknown;

    for (const candidate of candidates) {
      try {
        onProgress?.(`menyelesaikan embed ${candidate.source || "Oploverz"}`);
        const embedUrl = absoluteUrl(candidate.url, OPLOVERZ_SITE_URL);
        if (!embedUrl) continue;
        const media = await resolveEmbedMedia(this.client, embedUrl, episodeUrl);
        const probe = await probeMediaStream(media.mediaUrl, media.headers);
        onProgress?.(`stream terverifikasi (${probe.bytesVerified} byte)`);
        return {
          embedUrl,
          mediaUrl: media.mediaUrl,
          mediaType: media.mediaType,
          playbackMode: "direct",
          quality: cleanText(candidate.source).match(/\d{3,4}p/i)?.[0]?.toLowerCase() ?? "default",
          server: media.server,
          headers: media.headers,
          expiresAt: new Date(Date.now() + STREAM_URL_TTL_MS).toISOString(),
          bytesVerified: probe.bytesVerified,
        };
      } catch (error) {
        lastError = error;
      }
    }

    for (const candidate of candidates) {
      const embedUrl = absoluteUrl(candidate.url, OPLOVERZ_SITE_URL);
      if (!embedUrl) continue;
      onProgress?.("memeriksa player embed Oploverz");
      if (await verifyEmbedPage(this.client, embedUrl, episodeUrl)) {
        return {
          embedUrl,
          mediaUrl: "",
          mediaType: "mp4",
          playbackMode: "embed",
          quality: cleanText(candidate.source).match(/\d{3,4}p/i)?.[0]?.toLowerCase() ?? "default",
          server: "oploverz",
          headers: {},
          expiresAt: null,
          bytesVerified: 0,
        };
      }
    }

    throw lastError instanceof Error
      ? lastError
      : new NoPlayableStreamError("Tidak ada stream Oploverz yang bisa diverifikasi", episodeUrl);
  }

  async resolveStoredEmbed(embedUrl: string): Promise<{
    mediaUrl: string;
    mediaType: "mp4" | "hls";
    headers: Record<string, string>;
  }> {
    const media = await resolveEmbedMedia(this.client, embedUrl, `${OPLOVERZ_SITE_URL}/`);
    return {
      mediaUrl: media.mediaUrl,
      mediaType: media.mediaType,
      headers: media.headers,
    };
  }
}

export function createOploverzAdapter(): OploverzAdapter {
  return new OploverzAdapter();
}

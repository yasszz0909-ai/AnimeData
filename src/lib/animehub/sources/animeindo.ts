import * as cheerio from "cheerio";

import { ANIMEINDO_BASE_URL, STREAM_URL_TTL_MS } from "../config";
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
  probeMediaStream,
} from "../source-http";
import { cleanText, parseEpisodeKind } from "../text";
import type { SourceStatus } from "../types";

function absoluteUrl(value: string | null | undefined, base: string): string | null {
  if (!value) return null;
  try {
    return new URL(value, base).toString();
  } catch {
    return null;
  }
}

function episodeNumberFromUrl(value: string): number | null {
  const match = value.match(/-episode-(\d+)/i);
  if (!match) return null;
  const parsed = Number(match[1]);
  // Situs memuat halaman "episode-000" (prolog). Nomor < 1 membuat aturan
  // publikasi menandai judul sebagai HIDDEN, jadi lewati saja.
  if (!Number.isFinite(parsed) || parsed < 1) return null;
  return parsed;
}

export class AnimeindoAdapter implements AnimeSourceAdapter {
  source = "animeindo";
  private readonly client = new SourceHttpClient(undefined, undefined, "animeindo");

  async discoverPage(section: SourceSection, page: number): Promise<SourceDiscoveryPage> {
    // Situs hanya punya satu halaman daftar lengkap (tanpa filter status),
    // jadi section "completed" tidak perlu menduplikasi daftar yang sama.
    if (section !== "ongoing" || page > 1) {
      return { items: [], hasNextPage: false, page };
    }
    const html = await this.client.requestText(`${ANIMEINDO_BASE_URL}/anime-list/`);
    const $ = cheerio.load(html);
    const items: SourceAnimeListItem[] = [];
    const seen = new Set<string>();

    $("a[href^='/anime/']").each((_, element) => {
      const href = $(element).attr("href") ?? "";
      const match = href.match(/^\/anime\/([^/?#]+)\/?$/);
      if (!match) return;
      const slug = decodeURIComponent(match[1]);
      if (seen.has(slug)) return;
      const title = cleanText($(element).text());
      if (!title) return;
      seen.add(slug);
      items.push({
        source: this.source,
        sourceId: slug,
        sourceUrl: `${ANIMEINDO_BASE_URL}/anime/${slug}/`,
        title,
        posterUrl: null,
        sourceStatus: "ONGOING",
        latestEpisodeLabel: null,
      });
    });

    return { items, hasNextPage: false, page };
  }

  async fetchAnimeDetail(slug: string, fallbackStatus: SourceStatus): Promise<SourceAnimeDetail> {
    const detailUrl = `${ANIMEINDO_BASE_URL}/anime/${encodeURIComponent(slug)}/`;
    const html = await this.client.requestText(detailUrl);
    const $ = cheerio.load(html);

    const title =
      cleanText($("h1.title").first().text()) ||
      cleanText($("title").text()).replace(/\s*Subtitle Indonesia.*$/i, "");

    const posterUrl = absoluteUrl($("div.detail img").first().attr("src"), ANIMEINDO_BASE_URL);

    const genres: string[] = [];
    $("div.detail li a[href^='/genres/']").each((_, element) => {
      const name = cleanText($(element).text());
      if (name && !genres.includes(name)) genres.push(name);
    });

    const synopsis = cleanText($("div.detail p").first().text());

    const episodes: SourceEpisodeListItem[] = [];
    const seenEpisodes = new Set<string>();
    $("div.ep a[href]").each((_, element) => {
      const href = $(element).attr("href") ?? "";
      const number = episodeNumberFromUrl(href);
      if (number === null) return;
      const sourceUrl = absoluteUrl(href, ANIMEINDO_BASE_URL) ?? href;
      if (seenEpisodes.has(sourceUrl)) return;
      seenEpisodes.add(sourceUrl);
      episodes.push({
        sourceId: `${slug}-episode-${number}`,
        sourceUrl,
        title: cleanText($(element).text()) || `Episode ${number}`,
        number,
        kind: parseEpisodeKind(`episode ${number}`),
        airedAt: null,
      });
    });

    // Situs ini tidak menampilkan label tipe di halaman detail; satu-satunya
    // petunjuk yang bisa dipercaya ada di judul ("... Movie", "... (ONA)").
    // Sinopsis tidak dipakai karena kata "special"/"movie" di sana bukan tipe.
    const typeHint = title.match(/\b(TV|Movie|OVA|ONA|Special)\b/i);

    return {
      source: this.source,
      sourceId: slug,
      sourceUrl: detailUrl,
      title: title || slug,
      posterUrl,
      sourceStatus: fallbackStatus,
      latestEpisodeLabel: null,
      alternativeTitle: null,
      synopsis,
      type: typeHint ? typeHint[1] : null,
      year: null,
      totalEpisodes: episodes.length > 0 ? episodes.length : null,
      genres,
      episodes,
    };
  }

  async resolveEpisodeStream(
    episodeUrl: string,
    onProgress?: (stage: string) => void
  ): Promise<SourceEpisodeResolution> {
    const html = await this.client.requestText(episodeUrl);
    const $ = cheerio.load(html);
    const embedUrl = $("iframe[src]").first().attr("src") ?? null;
    if (!embedUrl) {
      throw new NoPlayableStreamError("Tidak ada embed Animeindo di halaman episode", episodeUrl);
    }
    onProgress?.("embed");

    const media = await resolveEmbedMedia(this.client, embedUrl, `${ANIMEINDO_BASE_URL}/`);
    const probe = await probeMediaStream(media.mediaUrl, media.headers);

    return {
      embedUrl,
      mediaUrl: media.mediaUrl,
      mediaType: media.mediaType,
      playbackMode: "embed",
      quality: "default",
      server: "animeindo",
      headers: media.headers,
      expiresAt: new Date(Date.now() + STREAM_URL_TTL_MS).toISOString(),
      bytesVerified: probe.bytesVerified,
    };
  }

  async resolveStoredEmbed(embedUrl: string): Promise<{
    mediaUrl: string;
    mediaType: "mp4" | "hls";
    headers: Record<string, string>;
  }> {
    const media = await resolveEmbedMedia(this.client, embedUrl, `${ANIMEINDO_BASE_URL}/`);
    return {
      mediaUrl: media.mediaUrl,
      mediaType: media.mediaType,
      headers: media.headers,
    };
  }
}

export function createAnimeindoAdapter(): AnimeindoAdapter {
  return new AnimeindoAdapter();
}

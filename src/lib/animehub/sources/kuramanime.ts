import * as cheerio from "cheerio";

import { KURAMANIME_BASE_URL, STREAM_URL_TTL_MS } from "../config";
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
  parseEpisodeNumber,
  parseTotalEpisodes,
  parseYear,
  qualityRank,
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

function normalizeKey(value: string): string {
  return cleanText(value).toLowerCase();
}

const supportedServers = new Set([
  "kuramadrive",
  "kuramadrive-v2",
  "filelions",
  "filemoon",
  "mega",
  "streamwish",
  "streamtape",
  "vidguard",
]);

function infoValue($: cheerio.CheerioAPI, label: string): string {
  const target = `${label}:`;
  const spans = $(".anime__details__widget span");
  for (let index = 0; index < spans.length; index += 1) {
    const span = spans.eq(index);
    if (normalizeKey(span.text()) !== normalizeKey(target)) continue;
    const row = span.closest(".row, li");
    if (!row.length) continue;
    return cleanText(row.text().replace(span.text(), ""));
  }
  return "";
}

function extractBackgroundUrl(value: string): string | null {
  const match = value.match(/url\((['"]?)(.*?)\1\)/);
  return match?.[2] ?? null;
}

export class KuramanimeAdapter implements AnimeSourceAdapter {
  source = "kuramanime";
  private readonly client = new SourceHttpClient();

  async discoverPage(section: SourceSection, page: number): Promise<SourceDiscoveryPage> {
    const url = `${KURAMANIME_BASE_URL}/anime?page=${page}`;
    const html = await this.client.requestText(url);
    const $ = cheerio.load(html);
    const items: SourceAnimeListItem[] = [];

    $(".product__item").each((_, element) => {
      const card = $(element);
      const anchor = card.find("a[href*='/anime/']").first();
      const link = anchor.attr("href");
      if (!link) return;
      const match = link.match(/\/anime\/(\d+)\/([^/?#]+)/);
      if (!match) return;
      const title =
        cleanText(card.find(".product__item__text h5, .product__item__text h3, h5, h3").first().text()) ||
        cleanText(anchor.attr("title") ?? "") ||
        cleanText(card.find("img").first().attr("alt"));
      if (!title) return;
      const cardStatus = cleanText(card.find(".d-none span").first().text());
      const fallbackStatus = section === "completed" ? "COMPLETED" : "ONGOING";

      items.push({
        source: this.source,
        sourceId: `${match[1]}/${match[2]}`,
        sourceUrl: absoluteUrl(link, KURAMANIME_BASE_URL) ?? link,
        title,
        posterUrl:
          absoluteUrl(card.find(".product__item__pic").first().attr("data-setbg") ?? "", KURAMANIME_BASE_URL) ??
          absoluteUrl(extractBackgroundUrl(card.find(".product__item__pic").first().attr("style") ?? ""), KURAMANIME_BASE_URL) ??
          absoluteUrl(card.find("img").first().attr("src"), KURAMANIME_BASE_URL),
        sourceStatus: normalizeSourceStatus(cardStatus, fallbackStatus),
        latestEpisodeLabel: null,
      });
    });

    const nextHref = $(".product__pagination a[rel='next'], .product__pagination a.next").first().attr("href");
    const hasNextPage =
      Boolean(nextHref) || $(`.product__pagination a[href*='page=${page + 1}']`).length > 0;

    return {
      items: items.filter((item, index, all) => all.findIndex((candidate) => candidate.sourceId === item.sourceId) === index),
      hasNextPage,
      page,
    };
  }

  async fetchAnimeDetail(slug: string, fallbackStatus: SourceStatus): Promise<SourceAnimeDetail> {
    const sourceUrl = `${KURAMANIME_BASE_URL}/anime/${slug}`;
    const html = await this.client.requestText(sourceUrl);
    const $ = cheerio.load(html);
    const rawTitle =
      cleanText($(".anime__details__title h1, .anime__details__title h2, .anime__details__text h1, h1").first().text()) ||
      cleanText($("meta[property='og:title']").attr("content") ?? "");
    const title = rawTitle.replace(/\s*[-–|]\s*Kuramanime\b.*$/i, "").trim();
    if (!title) throw new SourceRequestError("Judul anime Kuramanime tidak ditemukan", sourceUrl);

    const episodes: SourceEpisodeListItem[] = [];
    const episodeListHtml = $("#episodeLists").attr("data-content") ?? "";
    const $episodes = cheerio.load(episodeListHtml);
    $episodes("a[href*='/episode/']").each((_, element) => {
      const anchor = $episodes(element);
      const link = anchor.attr("href");
      if (!link) return;
      const match = link.match(/\/episode\/(\d+(?:\.\d+)?)/);
      if (!match) return;
      const number = Number(match[1]);
      if (!Number.isFinite(number) || number < 1) return;
      if (episodes.some((episode) => episode.number === number)) return;
      const titleText = cleanText(anchor.text()) || `Episode ${number}`;
      episodes.push({
        // Episode numbers are local to an anime. Include the anime slug so
        // "1", "2", ... cannot overwrite another title's episode sources.
        sourceId: `${slug}::${match[1]}`,
        sourceUrl: absoluteUrl(link, KURAMANIME_BASE_URL) ?? link,
        title: titleText,
        number,
        kind: parseEpisodeKind(titleText),
        airedAt: null,
      });
    });
    episodes.sort((a, b) => a.number - b.number);

    const totalEpisodes =
      parseTotalEpisodes(infoValue($, "Episode")) ??
      (episodes.length > 0 ? episodes[episodes.length - 1].number : null);
    const statusText = infoValue($, "Status");
    const seasonText = infoValue($, "Musim");
    const airingText = infoValue($, "Tayang");

    return {
      source: this.source,
      sourceId: slug,
      sourceUrl,
      title,
      posterUrl:
        absoluteUrl($("meta[property='og:image']").attr("content"), KURAMANIME_BASE_URL) ??
        absoluteUrl(
          extractBackgroundUrl($(".anime__details__pic").first().attr("style") ?? ""),
          KURAMANIME_BASE_URL
        ),
      sourceStatus: normalizeSourceStatus(statusText, fallbackStatus),
      latestEpisodeLabel: episodes.length > 0 ? `Episode ${episodes[episodes.length - 1].number}` : null,
      alternativeTitle: cleanText($(".anime__details__title span").first().text()) || null,
      synopsis: cleanText($(".anime__details__text p").first().text()),
      type: infoValue($, "Tipe") || null,
      year: parseYear(seasonText) ?? parseYear(airingText),
      totalEpisodes,
      genres: Array.from(
        new Set(
          $(".anime__details__widget a[href*='/properties/genre/']")
            .map((_, element) => cleanText($(element).text()))
            .get()
            .filter(Boolean)
        )
      ),
      episodes,
    };
  }

  async resolveEpisodeStream(
    episodeUrl: string,
    onProgress?: (stage: string) => void
  ): Promise<SourceEpisodeResolution> {
    onProgress?.("membaca halaman episode Kuramanime");
    const html = await this.client.requestSessionText(episodeUrl);
    const $ = cheerio.load(html);
    const scriptName = $("[data-kps]").first().attr("data-kps");
    const csrfToken = $("meta[name='csrf-token']").attr("content");
    if (!csrfToken) {
      throw new NoPlayableStreamError("Token player Kuramanime tidak ditemukan", episodeUrl);
    }

    const servers = $("select#changeServer > option")
      .map((_, element) => ({
        value: $(element).attr("value") ?? "",
        text: cleanText($(element).text()),
      }))
      .get()
      .filter((server) => server.value && supportedServers.has(server.value));
    if (servers.length === 0) {
      throw new NoPlayableStreamError("Server player Kuramanime tidak ditemukan", episodeUrl);
    }

    const assetsUrl = scriptName
      ? `${KURAMANIME_BASE_URL}/assets/js/${scriptName}.js`
      : `${KURAMANIME_BASE_URL}/assets/js/app-config-js.js`;
    onProgress?.("membaca konfigurasi player Kuramanime");
    const script = await this.client.requestSessionText(assetsUrl);
    const envMatch = script.match(/window\.process\s*=\s*\{[\s\S]*?env:\s*\{([\s\S]*?)\}[\s\S]*?\}/);
    if (!envMatch) throw new SourceRequestError("Konfigurasi player Kuramanime tidak ditemukan", assetsUrl);
    const env: Record<string, string> = {};
    for (const match of envMatch[1].matchAll(/(\w+):\s*['"]([^'"]+)['"]/g)) {
      env[match[1]] = match[2];
    }
    const authPath = `${env.MIX_PREFIX_AUTH_ROUTE_PARAM ?? ""}${env.MIX_AUTH_ROUTE_PARAM ?? ""}`;
    const tokenId = `${env.MIX_AUTH_KEY ?? ""}:${env.MIX_AUTH_TOKEN ?? ""}`;
    const tokenParam = env.MIX_PAGE_TOKEN_KEY ?? "";
    const serverParam = env.MIX_STREAM_SERVER_KEY ?? "";
    if (!authPath || !tokenId || !tokenParam || !serverParam) {
      throw new SourceRequestError("Konfigurasi token player Kuramanime tidak lengkap", assetsUrl);
    }

    let lastError: unknown;
    for (const server of servers) {
      try {
        onProgress?.(`meminta token server ${server.value}`);
        const headers = {
          "x-csrf-token": csrfToken,
          "x-fuck-id": tokenId,
          "x-request-id": Math.random().toString(36).slice(2, 10),
          "x-request-index": "0",
          "x-requested-with": "XMLHttpRequest",
          referer: episodeUrl,
        };
        const tokenResponse = await this.client.requestSessionText(
          `${KURAMANIME_BASE_URL}/${authPath}`,
          { headers }
        );
        const rawToken = tokenResponse.trim().replace(/^"|"$/g, "");
        if (!rawToken) continue;
        let hash = rawToken;
        try {
          const parsed = JSON.parse(rawToken) as { token?: unknown };
          if (typeof parsed.token === "string" && parsed.token) hash = parsed.token;
        } catch {
          // keep the raw token when the endpoint returns a plain string
        }

        const playerUrl = new URL(episodeUrl);
        playerUrl.searchParams.set(tokenParam, hash);
        playerUrl.searchParams.set(serverParam, server.value);
        onProgress?.(`membaca player ${server.value}`);
        const playerHtml = await this.client.requestSessionText(playerUrl.toString(), {
          headers: { referer: episodeUrl, "x-requested-with": "XMLHttpRequest" },
        });
        const $player = cheerio.load(playerHtml);
        const sources = $player("video#player > source, video#player source")
          .map((_, element) => ({
            src: $player(element).attr("src") ?? "",
            size: $player(element).attr("size") ?? "",
          }))
          .get()
          .filter((source) => source.src);
        sources.sort((a, b) => qualityRank(b.size) - qualityRank(a.size));

        for (const source of sources) {
          const mediaUrl = absoluteUrl(source.src, playerUrl.toString());
          if (!mediaUrl) continue;
          const probe = await probeMediaStream(mediaUrl, {
            referer: episodeUrl,
            "user-agent":
              "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36",
          });
          return {
            embedUrl: playerUrl.toString(),
            mediaUrl,
            mediaType: /\.m3u8(?:[?#]|$)/i.test(mediaUrl) ? "hls" : "mp4",
            quality: source.size ? `${source.size.replace(/p$/i, "")}p` : "default",
            server: server.value,
            headers: {
              referer: episodeUrl,
              "user-agent":
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36",
            },
            expiresAt: new Date(Date.now() + STREAM_URL_TTL_MS).toISOString(),
            bytesVerified: probe.bytesVerified,
          };
        }

        const iframe = $player("div.video-content iframe").first().attr("src");
        if (iframe) {
          const embedUrl = absoluteUrl(iframe, playerUrl.toString());
          if (embedUrl) {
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
          }
        }
      } catch (error) {
        lastError = error;
      }
    }

    throw lastError instanceof Error
      ? lastError
      : new NoPlayableStreamError("Tidak ada stream Kuramanime yang bisa diverifikasi", episodeUrl);
  }

  async resolveStoredEmbed(embedUrl: string): Promise<{
    mediaUrl: string;
    mediaType: "mp4" | "hls";
    headers: Record<string, string>;
  }> {
    const media = await resolveEmbedMedia(this.client, embedUrl, `${KURAMANIME_BASE_URL}/`);
    return {
      mediaUrl: media.mediaUrl,
      mediaType: media.mediaType,
      headers: media.headers,
    };
  }
}

export function createKuramanimeAdapter(): KuramanimeAdapter {
  return new KuramanimeAdapter();
}

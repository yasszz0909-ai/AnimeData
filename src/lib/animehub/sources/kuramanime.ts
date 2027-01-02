import { randomUUID } from "node:crypto";
import { createContext, runInContext } from "node:vm";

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

const BROWSER_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";
const TOKEN_CACHE_MS = 6 * 60 * 60 * 1000;
const TOKEN_SCRIPT_PATH = "/storage/leviathan.js";

type ScanState = "code" | "single" | "double" | "template" | "line" | "block";

/** Walk JavaScript code while skipping strings and comments. Regex literals are
 * not parsed; the generated player script only uses simple literals. */
function scanCodeChars(
  source: string,
  start: number,
  onCodeChar: (char: string, index: number) => boolean | void
): void {
  let state: ScanState = "code";
  for (let index = start; index < source.length; index += 1) {
    const char = source[index];
    const next = source[index + 1];
    if (state === "line") {
      if (char === "\n") state = "code";
      continue;
    }
    if (state === "block") {
      if (char === "*" && next === "/") {
        state = "code";
        index += 1;
      }
      continue;
    }
    if (state === "single" || state === "double" || state === "template") {
      if (char === "\\") {
        index += 1;
        continue;
      }
      if (char === "'" && state === "single") state = "code";
      else if (char === '"' && state === "double") state = "code";
      else if (char === "`" && state === "template") state = "code";
      continue;
    }
    if (char === "/" && next === "/") {
      state = "line";
      index += 1;
      continue;
    }
    if (char === "/" && next === "*") {
      state = "block";
      index += 1;
      continue;
    }
    if (char === "'") {
      state = "single";
      continue;
    }
    if (char === '"') {
      state = "double";
      continue;
    }
    if (char === "`") {
      state = "template";
      continue;
    }
    if (onCodeChar(char, index) === false) return;
  }
}

function balancedEnd(source: string, start: number): number {
  let depth = 0;
  let end = -1;
  scanCodeChars(source, start, (char, index) => {
    if (char === "{" || char === "(" || char === "[") depth += 1;
    else if (char === "}" || char === ")" || char === "]") {
      depth -= 1;
      if (depth === 0 && index > start) {
        end = index;
        return false;
      }
    }
    return true;
  });
  return end;
}

function unclosedDelimiters(source: string): string[] {
  const stack: string[] = [];
  scanCodeChars(source, 0, (char) => {
    if (char === "(") stack.push(")");
    else if (char === "[") stack.push("]");
    else if (char === "{") stack.push("}");
    else if (char === ")" || char === "]" || char === "}") {
      if (stack[stack.length - 1] === char) stack.pop();
    }
  });
  return stack;
}

function topLevelComma(source: string, start: number): number {
  let depth = 0;
  let comma = -1;
  scanCodeChars(source, start, (char, index) => {
    if (char === "{" || char === "(" || char === "[") depth += 1;
    else if (char === "}" || char === ")" || char === "]") depth -= 1;
    else if (char === "," && depth === 0) {
      comma = index;
      return false;
    }
    return true;
  });
  return comma;
}

function extractFunctionDeclaration(source: string, name: string): string | null {
  const match = source.match(new RegExp(`function\\s+${name}\\s*\\(`));
  if (!match || match.index === undefined) return null;
  const open = source.indexOf("{", match.index);
  if (open < 0) return null;
  const end = balancedEnd(source, open);
  return end < 0 ? null : source.slice(match.index, end + 1);
}

/**
 * Kuramanime rotates a static authorization token inside leviathan.js. The
 * token expression is evaluated from decoder functions that are declared in
 * the same IIFE, so run the prefix with the open call completed first.
 */
function extractAuthorizationToken(source: string): string {
  const tokenStart = source.indexOf("(function(){const _0x951099");
  if (tokenStart < 0) throw new Error("Struktur token Kuramanime berubah");
  const prefix = source.slice(0, tokenStart);
  const closers = unclosedDelimiters(prefix).reverse().join("");
  const context = createContext({ console });
  runInContext(`${prefix}0${closers};`, context, { timeout: 5000 });

  const declaration = source.indexOf("const _0x951099", tokenStart);
  if (declaration < 0) throw new Error("Objek token Kuramanime tidak ditemukan");
  const objectStart = source.indexOf("{", declaration);
  if (objectStart < 0) throw new Error("Objek token Kuramanime tidak ditemukan");
  const objectEnd = balancedEnd(source, objectStart);
  if (objectEnd < 0) throw new Error("Objek token Kuramanime tidak lengkap");

  const objectSource = source.slice(objectStart, objectEnd + 1);
  const keyMatch = objectSource.match(/(?:['"]bedql['"]|bedql)\s*:/);
  if (!keyMatch || keyMatch.index === undefined) throw new Error("Token Kuramanime tidak ditemukan");
  const valueStart = objectSource.indexOf(":", keyMatch.index) + 1;
  const valueEnd = topLevelComma(objectSource, valueStart);
  const expression = objectSource.slice(valueStart, valueEnd < 0 ? objectSource.length : valueEnd).trim();
  if (!expression) throw new Error("Token Kuramanime kosong");

  const names = Array.from(new Set(expression.match(/_0x[0-9a-f]+/g) ?? []));
  const declarations = names
    .map((name) => extractFunctionDeclaration(source, name))
    .filter((declarationSource): declarationSource is string => Boolean(declarationSource));
  const token = runInContext(`${declarations.join("\n")}\n(${expression})`, context, { timeout: 5000 });
  if (typeof token !== "string" || token.length < 16) throw new Error("Token Kuramanime tidak valid");
  return token;
}

function checkEpisodeUrl(episodeUrl: string): string | null {
  try {
    const match = new URL(episodeUrl).pathname.match(/\/anime\/(\d+)\/.*?\/episode\/(\d+(?:\.\d+)?)(?:\/|$)/);
    if (!match) return null;
    return `${KURAMANIME_BASE_URL}/anime/${match[1]}/episode/${match[2]}/check-episode`;
  } catch {
    return null;
  }
}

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

function redactUrls(message: string): string {
  return message.replace(/https?:\/\/[^\s"'<>]+/gi, (value) => {
    try {
      const url = new URL(value);
      url.search = "";
      url.hash = "";
      return url.toString();
    } catch {
      return "[url]";
    }
  });
}

export class KuramanimeAdapter implements AnimeSourceAdapter {
  source = "kuramanime";
  private readonly client = new SourceHttpClient(
    Number(process.env.KURAMANIME_DELAY_MS ?? 800),
    Number(process.env.KURAMANIME_CONCURRENCY ?? 2),
    "kuramanime"
  );
  private visitorId: string | null = null;
  private authorizationToken: { scriptUrl: string; value: string; expiresAt: number } | null = null;
  private playerConfig: { scriptUrl: string; value: Record<string, string>; expiresAt: number } | null = null;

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
      // Sebagian kartu rusak: anchor menunjuk nama berkas gambar
      // (".../anime/1365/103219l.jpg") sehingga judulnya menjadi "103219l.jpg".
      // Jangan pernah simpan baris sampah seperti itu ke katalog.
      if (/\.(?:jpe?g|png|webp|gif|avif)$/i.test(title) || /\.[a-z0-9]{2,4}$/i.test(match[2])) return;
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
    const title = rawTitle.replace(/\s*[-â€“|]\s*Kuramanime\b.*$/i, "").trim();
    if (!title) throw new SourceRequestError("Judul anime Kuramanime tidak ditemukan", sourceUrl);

    const episodes: SourceEpisodeListItem[] = [];
    const seenNumbers = new Set<number>();
    const seenPages = new Set<number>([1]);

    const addPageEpisodes = (html: string): string[] => {
      if (!html) return [];
      const $episodes = cheerio.load(html);
      $episodes("a[href*='/episode/']").each((_, element) => {
        const anchor = $episodes(element);
        // "Pilihan Cepat" adds first/last episode shortcuts with the secondary
        // button style. They are not the current page's episode list.
        if ((anchor.attr("class") ?? "").includes("btn-secondary")) return;
        const link = anchor.attr("href");
        if (!link) return;
        const match = link.match(/\/episode\/(\d+(?:\.\d+)?)/);
        if (!match) return;
        const number = Number(match[1]);
        if (!Number.isFinite(number) || number < 1) return;
        if (seenNumbers.has(number)) return;
        seenNumbers.add(number);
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

      const pageHrefs = $episodes(".page__link__episode")
        .map((_, element) => $episodes(element).attr("href") ?? "")
        .get()
        .filter(Boolean);
      const nextHref = $episodes("a[rel='next']").first().attr("href");
      if (nextHref) pageHrefs.push(nextHref);
      return pageHrefs;
    };

    let page$ = $;
    let pageNumber = 1;
    for (let fetched = 0; fetched < 500; fetched += 1) {
      const content = page$("#episodeLists").attr("data-content") ?? "";
      const contentPageHrefs = addPageEpisodes(content);
      if (!content) addPageEpisodes(page$("#episodeLists").html() ?? "");

      // An empty page marks the real end of the list. Do not keep following
      // stale pagination links beyond it.
      if (pageNumber > 1 && !content && page$("#episodeLists a[href*='/episode/']").length === 0) break;

      const pages = contentPageHrefs
        .map((href) => {
          try {
            const next = Number(new URL(href, sourceUrl).searchParams.get("page"));
            return Number.isFinite(next) && next > pageNumber ? next : null;
          } catch {
            return null;
          }
        })
        .filter((value): value is number => value !== null);

      if (pages.length === 0) break;
      const nextPage = Math.min(...pages);
      if (!Number.isFinite(nextPage) || nextPage <= pageNumber || seenPages.has(nextPage)) break;
      seenPages.add(nextPage);
      pageNumber = nextPage;
      const nextHtml = await this.client.requestText(`${sourceUrl}?page=${pageNumber}`);
      page$ = cheerio.load(nextHtml);
    }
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
            .map((_, element) => cleanText($(element).text()).replace(/[,;]+$/g, ""))
            .get()
            .filter(Boolean)
        )
      ),
      episodes,
    };
  }

  private ensureVisitorId(): void {
    if (!this.visitorId) this.visitorId = `${randomUUID()}-${Date.now()}`;
    this.client.setCookie("kuramanime_vsid", this.visitorId);
  }

  /**
   * Konfigurasi player (route token, kunci, dsb.) diambil dari bundle JS situs.
   * Isinya stabil selama beberapa jam; menyimpannya menghapus satu permintaan
   * HTTP pada setiap verifikasi episode.
   */
  private async loadPlayerConfig(scriptUrl: string): Promise<Record<string, string>> {
    if (
      this.playerConfig &&
      this.playerConfig.scriptUrl === scriptUrl &&
      this.playerConfig.expiresAt > Date.now()
    ) {
      return this.playerConfig.value;
    }
    const script = await this.client.requestSessionText(scriptUrl);
    const envMatch = script.match(/window\.process\s*=\s*\{[\s\S]*?env:\s*\{([\s\S]*?)\}[\s\S]*?\}/);
    if (!envMatch) throw new SourceRequestError("Konfigurasi player Kuramanime tidak ditemukan", scriptUrl);
    const env: Record<string, string> = {};
    for (const match of envMatch[1].matchAll(/(\w+):\s*['"]([^'"]+)['"]/g)) {
      env[match[1]] = match[2];
    }
    this.playerConfig = {
      scriptUrl,
      value: env,
      expiresAt: Date.now() + TOKEN_CACHE_MS,
    };
    return env;
  }

  private async loadAuthorizationToken(scriptUrl: string): Promise<string> {
    if (
      this.authorizationToken &&
      this.authorizationToken.scriptUrl === scriptUrl &&
      this.authorizationToken.expiresAt > Date.now()
    ) {
      return this.authorizationToken.value;
    }
    const script = await this.client.requestSessionText(scriptUrl);
    let token: string;
    try {
      token = extractAuthorizationToken(script);
    } catch (error) {
      throw new SourceRequestError(
        error instanceof Error ? error.message : "Token player Kuramanime tidak dapat dibaca",
        scriptUrl
      );
    }
    this.authorizationToken = {
      scriptUrl,
      value: token,
      expiresAt: Date.now() + TOKEN_CACHE_MS,
    };
    return token;
  }

  private wrapStreamError(error: unknown, context: string, episodeUrl: string): SourceRequestError {
    const message = redactUrls(error instanceof Error ? error.message : "stream tidak dapat diverifikasi");
    return new SourceRequestError(
      `${context}: ${message}`,
      episodeUrl,
      error instanceof SourceRequestError ? error.status : null
    );
  }

  async resolveEpisodeStream(
    episodeUrl: string,
    onProgress?: (stage: string) => void
  ): Promise<SourceEpisodeResolution> {
    this.ensureVisitorId();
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
    const env = await this.loadPlayerConfig(assetsUrl);
    const authPath = `${env.MIX_PREFIX_AUTH_ROUTE_PARAM ?? ""}${env.MIX_AUTH_ROUTE_PARAM ?? ""}`;
    const tokenId = `${env.MIX_AUTH_KEY ?? ""}:${env.MIX_AUTH_TOKEN ?? ""}`;
    const tokenParam = env.MIX_PAGE_TOKEN_KEY ?? "";
    const serverParam = env.MIX_STREAM_SERVER_KEY ?? "";
    if (!authPath || !tokenId || !tokenParam || !serverParam) {
      throw new SourceRequestError("Konfigurasi token player Kuramanime tidak lengkap", assetsUrl);
    }

    const tokenScriptPath =
      $("#tokenAuthJs").attr("value") ||
      $("script[src*='leviathan']").attr("src") ||
      TOKEN_SCRIPT_PATH;
    const tokenScriptUrl =
      absoluteUrl(tokenScriptPath, KURAMANIME_BASE_URL) ??
      `${KURAMANIME_BASE_URL}${TOKEN_SCRIPT_PATH}`;
    onProgress?.("membaca token player Kuramanime");
    const authorizationToken = await this.loadAuthorizationToken(tokenScriptUrl);
    const checkUrl = checkEpisodeUrl(episodeUrl);

    let lastError: unknown;
    let tokenMayBeStale = false;
    // Rangkaian token -> tandai -> player untuk satu server bisa memakan
    // puluhan detik saat lewat proxy. Batasi jumlah server yang dicoba per
    // verifikasi supaya satu episode tidak menghabiskan seluruh anggaran waktu
    // worker; server yang paling sering berhasil dicoba lebih dulu.
    const maxServers = Math.max(
      1,
      Math.min(servers.length, Number(process.env.KURAMANIME_MAX_SERVERS ?? 4))
    );
    const serverRank = (value: string): number => {
      const order = [
        "kuramadrive",
        "kuramadrive-v2",
        "mega",
        "filemoon",
        "streamwish",
        "filelions",
        "streamtape",
        "vidguard",
      ];
      const index = order.indexOf(value);
      return index === -1 ? order.length : index;
    };
    const candidateServers = [...servers]
      .sort((left, right) => serverRank(left.value) - serverRank(right.value))
      .slice(0, maxServers);
    for (const server of candidateServers) {
      try {
        onProgress?.(`meminta token server ${server.value}`);
        const headers: Record<string, string> = {
          "x-csrf-token": csrfToken,
          "x-fuck-id": tokenId,
          "x-request-id": Math.random().toString(36).slice(2, 8),
          "x-request-index": "0",
          "x-requested-with": "XMLHttpRequest",
          referer: episodeUrl,
        };
        const tokenResponse = await this.client.requestSessionText(
          `${KURAMANIME_BASE_URL}/${authPath.replace(/^\/+/, "")}`,
          { headers }
        );
        const rawToken = tokenResponse.trim().replace(/^"|"$/g, "");
        if (!rawToken) {
          lastError = new NoPlayableStreamError(`Kuramanime ${server.value}: token halaman kosong`, episodeUrl);
          continue;
        }
        let hash = rawToken;
        try {
          const parsed = JSON.parse(rawToken) as { token?: unknown };
          if (typeof parsed.token === "string" && parsed.token) hash = parsed.token;
        } catch {
          // keep the raw token when the endpoint returns a plain string
        }

        if (checkUrl) {
          onProgress?.(`menandai episode untuk server ${server.value}`);
          const checked = await this.client.requestSessionText(checkUrl, { headers });
          if (checked.trim().replace(/^"|"$/g, "") !== "1") {
            lastError = new NoPlayableStreamError(
              `Kuramanime ${server.value}: episode belum ditandai siap`,
              episodeUrl
            );
            continue;
          }
        }

        const playerUrl = new URL(episodeUrl);
        playerUrl.searchParams.set(tokenParam, hash);
        playerUrl.searchParams.set(serverParam, server.value);
        playerUrl.searchParams.set("page", "1");
        onProgress?.(`membaca player ${server.value}`);
        const playerHtml = await this.client.requestSessionText(playerUrl.toString(), {
          method: "POST",
          headers: {
            "x-csrf-token": csrfToken,
            "x-requested-with": "XMLHttpRequest",
            accept: "text/html, */*; q=0.01",
            "content-type": "application/x-www-form-urlencoded; charset=UTF-8",
          },
          body: new URLSearchParams({ authorization: authorizationToken }).toString(),
        });
        const $player = cheerio.load(playerHtml);
        const seenSources = new Set<string>();
        const sources = $player("video#player source")
          .map((_, element) => ({
            src: $player(element).attr("src") ?? "",
            size: $player(element).attr("size") ?? "",
          }))
          .get()
          .filter((source) => {
            if (!source.src || seenSources.has(source.src)) return false;
            seenSources.add(source.src);
            return true;
          });
        const directSrc = $player("video#player").attr("src");
        if (directSrc && !seenSources.has(directSrc)) {
          seenSources.add(directSrc);
          sources.push({ src: directSrc, size: $player("video#player").attr("size") ?? "" });
        }
        sources.sort((a, b) => qualityRank(b.size) - qualityRank(a.size));

        const iframe = $player("div.video-content iframe").first().attr("src") ?? "";
        if (sources.length === 0 && !iframe) {
          tokenMayBeStale = true;
          lastError = new NoPlayableStreamError(`Kuramanime ${server.value}: player kosong`, episodeUrl);
          continue;
        }

        for (const source of sources) {
          const mediaUrl = absoluteUrl(source.src, playerUrl.toString());
          if (!mediaUrl) continue;
          try {
            const probe = await probeMediaStream(mediaUrl, {
              referer: episodeUrl,
              "user-agent": BROWSER_USER_AGENT,
            });
            return {
              embedUrl: playerUrl.toString(),
              mediaUrl,
              mediaType: /\.m3u8(?:[?#]|$)/i.test(mediaUrl) ? "hls" : "mp4",
              quality: source.size ? `${source.size.replace(/p$/i, "")}p` : "default",
              server: server.value,
              headers: { referer: episodeUrl, "user-agent": BROWSER_USER_AGENT },
              expiresAt: new Date(Date.now() + STREAM_URL_TTL_MS).toISOString(),
              bytesVerified: probe.bytesVerified,
            };
          } catch (error) {
            lastError = this.wrapStreamError(
              error,
              `Kuramanime ${server.value} (${new URL(mediaUrl).host})`,
              episodeUrl
            );
          }
        }

        if (iframe) {
          const embedUrl = absoluteUrl(iframe, playerUrl.toString());
          if (embedUrl) {
            try {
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
              onProgress?.(`memeriksa player embed ${server.value}`);
              if (await verifyEmbedPage(this.client, embedUrl, episodeUrl)) {
                return {
                  embedUrl,
                  mediaUrl: "",
                  mediaType: "mp4",
                  playbackMode: "embed",
                  quality: "default",
                  server: `${server.value} (${new URL(embedUrl).host})`,
                  headers: {},
                  expiresAt: null,
                  bytesVerified: 0,
                };
              }
              lastError = this.wrapStreamError(
                error,
                `Kuramanime ${server.value} (${new URL(embedUrl).host})`,
                episodeUrl
              );
            }
          }
        }
      } catch (error) {
        lastError = this.wrapStreamError(error, `Kuramanime ${server.value}`, episodeUrl);
      }
    }

    if (tokenMayBeStale) this.authorizationToken = null;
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
